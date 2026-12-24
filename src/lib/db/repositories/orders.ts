import { Order, OrderStatus, SparkOrderReceipt } from '@/types';
import { connectToDatabase, isDbConfigured } from '../client';
import { OrderModel } from '../models/Order';
import { mockStore } from '../mock-store';
import { hydrateOrder } from './orders/order-hydrator';
import { createOrder } from './orders/order-creator';
import {
  getOrders,
  getOrderByCode,
  getOrderById,
  getOrdersByPhone
} from './orders/order-query';
import {
  getNextQueuedOrder,
  getUndispatchedQueueCount,
  getActiveTelegramUnclaimedOrder
} from './orders/order-queue';
import {
  getOrderByInvoiceId,
  attachInvoiceToOrder,
  updateOrderPaymentSuccess
} from './orders/order-invoice';

export * from './orders/order-hydrator';
export * from './orders/order-creator';
export * from './orders/order-query';
export * from './orders/order-queue';
export * from './orders/order-invoice';

export const ordersRepository = {
  hydrateOrder,
  createOrder,
  getOrders,
  getOrderByCode,
  getOrderById,
  getOrdersByPhone,
  getNextQueuedOrder,
  getUndispatchedQueueCount,
  getActiveTelegramUnclaimedOrder,
  getOrderByInvoiceId,
  attachInvoiceToOrder,
  updateOrderPaymentSuccess,

  async updateOrderStatus(
    orderIdCode: string,
    status: OrderStatus,
    options?: {
      telegramUserId?: number;
      workerTelegramId?: number;
      isAdminOverride?: boolean;
      notes?: string;
      customerNotes?: string;
    }
  ): Promise<{ success: boolean; message: string; order?: Order }> {
    const order = await getOrderByCode(orderIdCode);
    if (!order) {
      return { success: false, message: 'অর্ডারটি খুঁজে পাওয়া যায়নি।' };
    }

    const { isAdminOverride = false, notes, customerNotes } = options || {};
    const telegramUserId = options?.telegramUserId ?? options?.workerTelegramId;
    const finalNotes = notes || customerNotes;

    // 1. Worker Lock Check: If not an admin override, verify that this worker owns the order
    if (!isAdminOverride && telegramUserId) {
      const isAssignedToThisWorker = order.current_worker?.telegram_user_id === telegramUserId;
      if (order.current_worker && !isAssignedToThisWorker) {
        const assignedName = order.current_worker.full_name || 'অন্য একজন কর্মী';
        return {
          success: false,
          message: `এই অর্ডারটি ইতোমধ্যে ${assignedName} ক্লেইম করেছেন। শুধুমাত্র তিনি অথবা অ্যাডমিন প্যানেল এটি পরিবর্তন করতে পারবেন।`
        };
      }
    }

    // 2. Admin Override Actions
    if (isAdminOverride && (status === 'PENDING_CLAIM' || status === 'PENDING_PAYMENT' || status === 'CANCELLED')) {
      if (status === 'PENDING_CLAIM' || status === 'PENDING_PAYMENT') {
        order.current_worker = undefined;
      }
    }

    const mergedNotes = finalNotes
      ? (order.customer_notes && !finalNotes.includes(order.customer_notes) && !order.customer_notes.includes(finalNotes)
          ? `${order.customer_notes} | ${finalNotes}`
          : finalNotes)
      : order.customer_notes;

    // Record completion time once, the first time the order becomes DELIVERED.
    const deliveredAt = status === 'DELIVERED' && order.status !== 'DELIVERED'
      ? new Date().toISOString()
      : null;

    order.status = status;
    if (mergedNotes) {
      order.customer_notes = mergedNotes;
    }
    order.updated_at = new Date().toISOString();
    if (deliveredAt) {
      order.delivered_at = deliveredAt;
    }

    for (const o of mockStore.orders.values()) {
      if (o.order_id.toUpperCase() === orderIdCode.toUpperCase() || o.id === order.id) {
        o.status = status;
        if (mergedNotes) {
          o.customer_notes = mergedNotes;
        }
        o.updated_at = new Date().toISOString();
        if (deliveredAt) {
          o.delivered_at = deliveredAt;
        }
        if (status === 'PENDING_CLAIM' || status === 'PENDING_PAYMENT') {
          o.current_worker = undefined;
        }
        break;
      }
    }

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        const updatePayload: Record<string, any> = {
          status,
          updated_at: new Date().toISOString()
        };
        if (mergedNotes) {
          updatePayload.customer_notes = mergedNotes;
        }
        if (deliveredAt) {
          updatePayload.delivered_at = deliveredAt;
        }
        if (isAdminOverride && (status === 'PENDING_CLAIM' || status === 'PENDING_PAYMENT')) {
          updatePayload.current_worker = null;
        }

        await OrderModel.updateOne(
          { $or: [{ order_id: orderIdCode }, { id: order.id }] },
          { $set: updatePayload }
        );
      } catch (err) {
        console.error('[MongoDB updateOrderStatus error]:', err);
      }
    }

    return { success: true, message: `Status updated to ${status}`, order: hydrateOrder(order) };
  },

  /**
   * Atomically claim the right to post a NEW order card to the Telegram group.
   * Succeeds only if the order has no telegram_message_id yet and no other
   * process holds a fresh dispatch lock. Prevents duplicate group notifications
   * when webhook, verify route, reconciler and queue race on the same order.
   */
  async claimTelegramDispatch(orderIdCodeOrId: string, lockMs = 60_000): Promise<boolean> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - lockMs).toISOString();

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        const res = await OrderModel.updateOne(
          {
            $and: [
              { $or: [{ id: orderIdCodeOrId }, { order_id: orderIdCodeOrId }] },
              { $or: [{ telegram_message_id: null }, { telegram_message_id: { $exists: false } }] },
              {
                $or: [
                  { telegram_dispatch_lock: null },
                  { telegram_dispatch_lock: { $exists: false } },
                  { telegram_dispatch_lock: { $lt: staleBefore } }
                ]
              }
            ]
          },
          { $set: { telegram_dispatch_lock: now.toISOString() } }
        );
        return res.modifiedCount === 1;
      } catch (err) {
        console.error('[MongoDB claimTelegramDispatch error]:', err);
        return false;
      }
    }

    for (const o of mockStore.orders.values()) {
      if (o.id === orderIdCodeOrId || o.order_id.toLowerCase() === orderIdCodeOrId.toLowerCase()) {
        const lock = (o as Order & { telegram_dispatch_lock?: string | null }).telegram_dispatch_lock;
        if (o.telegram_message_id || (lock && lock >= staleBefore)) return false;
        (o as Order & { telegram_dispatch_lock?: string | null }).telegram_dispatch_lock = now.toISOString();
        return true;
      }
    }
    return false;
  },

  /** Release a dispatch claim (used when the Telegram send failed so a retry can happen). */
  async releaseTelegramDispatch(orderIdCodeOrId: string): Promise<void> {
    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        await OrderModel.updateOne(
          { $or: [{ id: orderIdCodeOrId }, { order_id: orderIdCodeOrId }] },
          { $set: { telegram_dispatch_lock: null } }
        );
      } catch (err) {
        console.error('[MongoDB releaseTelegramDispatch error]:', err);
      }
    }
    for (const o of mockStore.orders.values()) {
      if (o.id === orderIdCodeOrId || o.order_id.toLowerCase() === orderIdCodeOrId.toLowerCase()) {
        (o as Order & { telegram_dispatch_lock?: string | null }).telegram_dispatch_lock = null;
        break;
      }
    }
  },

  async updateOrderTelegramMessageId(orderIdCodeOrId: string, messageId: number | null): Promise<void> {
    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        await OrderModel.updateOne(
          { $or: [{ id: orderIdCodeOrId }, { order_id: orderIdCodeOrId }] },
          {
            $set: {
              telegram_message_id: messageId,
              updated_at: new Date().toISOString(),
              // Clearing the message id means an intentional re-dispatch — drop any old lock too.
              ...(messageId === null ? { telegram_dispatch_lock: null } : {})
            }
          }
        );
      } catch (err) {
        console.error('[MongoDB updateOrderTelegramMessageId error]:', err);
      }
    }

    for (const o of mockStore.orders.values()) {
      if (o.id === orderIdCodeOrId || o.order_id.toLowerCase() === orderIdCodeOrId.toLowerCase()) {
        o.telegram_message_id = messageId;
        break;
      }
    }
  },

  /**
   * Persist Spark Midasbuy receipt snapshot on an order (used for WhatsApp invoice image & admin resend)
   */
  async saveOrderSparkReceipt(
    orderIdCodeOrId: string,
    receipt: SparkOrderReceipt
  ): Promise<Order | null> {
    const now = new Date().toISOString();

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        await OrderModel.updateOne(
          { $or: [{ order_id: orderIdCodeOrId }, { id: orderIdCodeOrId }] },
          { $set: { spark_receipt: receipt, updated_at: now } }
        );
      } catch (err) {
        console.error('[MongoDB saveOrderSparkReceipt error]:', err);
      }
    }

    for (const o of mockStore.orders.values()) {
      if (o.order_id.toUpperCase() === orderIdCodeOrId.toUpperCase() || o.id === orderIdCodeOrId) {
        o.spark_receipt = receipt;
        o.updated_at = now;
        break;
      }
    }

    return await getOrderByCode(orderIdCodeOrId);
  },

  /**
   * Record timestamp (and optional resend counter increment) when Spark invoice image(s) are sent on WhatsApp
   */
  async recordSparkInvoiceSent(
    orderIdCodeOrId: string,
    options?: { isResend?: boolean }
  ): Promise<Order | null> {
    const existing = await getOrderByCode(orderIdCodeOrId);
    if (!existing?.spark_receipt) return existing;

    const now = new Date().toISOString();
    const updatedReceipt: SparkOrderReceipt = {
      ...existing.spark_receipt,
      invoice_sent_at: now,
      resend_count: options?.isResend
        ? (existing.spark_receipt.resend_count || 0) + 1
        : (existing.spark_receipt.resend_count || 0)
    };

    return await this.saveOrderSparkReceipt(existing.order_id, updatedReceipt);
  }
};
