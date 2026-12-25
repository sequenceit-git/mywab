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

/**
 * True when an order has been 100% auto-fulfilled (Spark, Pinex, or legacy Kokos)
 * and must NEVER be dispatched to the Telegram worker claim queue.
 * Partial auto-fulfillments still require manual completion and return false.
 */
export function isOrderAutoFulfilled(
  order?: Pick<Order, 'customer_notes' | 'spark_receipt'> | null
): boolean {
  if (!order) return false;
  if (order.spark_receipt && Array.isArray(order.spark_receipt.rows) && order.spark_receipt.rows.length > 0) {
    return true;
  }
  const notes = order.customer_notes || '';
  if (notes.includes('Partial Spark Auto-Fulfilled') || notes.includes('Partial Kokos Auto-Fulfilled')) {
    return false;
  }
  return (
    notes.includes('Spark Auto-Fulfilled') ||
    notes.includes('Pinex Auto-Fulfilled') ||
    notes.includes('Kokos Auto-Fulfilled')
  );
}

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
   * Succeeds only if the order has no telegram_message_id yet, no other process holds
   * a fresh dispatch lock, and (unless allowDelivered is set) the order is not already
   * DELIVERED, CANCELLED, PROCESSING, or Spark auto-fulfilled.
   */
  async claimTelegramDispatch(
    orderIdCodeOrId: string,
    lockMs = 60_000,
    options?: { allowDelivered?: boolean }
  ): Promise<boolean> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - lockMs).toISOString();
    const allowDelivered = Boolean(options?.allowDelivered);

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        const conditions: Record<string, any>[] = [
          { $or: [{ id: orderIdCodeOrId }, { order_id: orderIdCodeOrId }] },
          { $or: [{ telegram_message_id: null }, { telegram_message_id: { $exists: false } }] },
          {
            $or: [
              { telegram_dispatch_lock: null },
              { telegram_dispatch_lock: { $exists: false } },
              { telegram_dispatch_lock: { $lt: staleBefore } }
            ]
          }
        ];

        if (!allowDelivered) {
          conditions.push({ status: { $nin: ['DELIVERED', 'CANCELLED', 'PROCESSING'] } });
          conditions.push({ $or: [{ spark_receipt: null }, { spark_receipt: { $exists: false } }] });
        }

        const res = await OrderModel.updateOne(
          { $and: conditions },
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
        if (
          !allowDelivered &&
          (['DELIVERED', 'CANCELLED', 'PROCESSING'].includes(o.status) || isOrderAutoFulfilled(o))
        ) {
          return false;
        }
        (o as Order & { telegram_dispatch_lock?: string | null }).telegram_dispatch_lock = now.toISOString();
        return true;
      }
    }
    return false;
  },

  /**
   * Atomically recover a paid order that was left unassigned and undispatched to Telegram.
   * Refuses to touch DELIVERED, CANCELLED, CLAIMED, auto-fulfilled, already-dispatched,
   * or freshly-updated PROCESSING orders so self-healing can never downgrade or steal
   * an in-flight/completed auto-topup order.
   */
  async recoverStuckOrderToPendingClaim(
    orderIdCode: string,
    staleGraceMs: number
  ): Promise<Order | null> {
    const fresh = await getOrderByCode(orderIdCode);
    if (!fresh) return null;

    if (
      !fresh.trx_id ||
      fresh.current_worker ||
      fresh.telegram_message_id ||
      fresh.status === 'DELIVERED' ||
      fresh.status === 'CANCELLED' ||
      isOrderAutoFulfilled(fresh)
    ) {
      return null;
    }

    if (fresh.status === 'PENDING_CLAIM') {
      return fresh;
    }

    if (fresh.status !== 'PROCESSING') {
      return null;
    }

    const now = Date.now();
    const staleBeforeIso = new Date(now - staleGraceMs).toISOString();
    const updatedMs = new Date(fresh.updated_at || fresh.created_at).getTime();
    if (Number.isFinite(updatedMs) && now - updatedMs < staleGraceMs) {
      return null;
    }

    const nowIso = new Date(now).toISOString();

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        const updated = await OrderModel.findOneAndUpdate(
          {
            $and: [
              { $or: [{ order_id: fresh.order_id }, { id: fresh.id }] },
              { status: 'PROCESSING' },
              { trx_id: { $ne: null } },
              { $or: [{ current_worker: null }, { current_worker: { $exists: false } }] },
              { $or: [{ telegram_message_id: null }, { telegram_message_id: { $exists: false } }] },
              { $or: [{ spark_receipt: null }, { spark_receipt: { $exists: false } }] },
              { updated_at: { $lte: staleBeforeIso } }
            ]
          },
          {
            $set: {
              status: 'PENDING_CLAIM',
              current_worker: null,
              updated_at: nowIso
            }
          },
          { new: true }
        ).lean();

        if (!updated) return null;
        const hydrated = hydrateOrder(updated);
        if (isOrderAutoFulfilled(hydrated)) return null;

        for (const o of mockStore.orders.values()) {
          if (o.order_id.toUpperCase() === fresh.order_id.toUpperCase() || o.id === fresh.id) {
            o.status = 'PENDING_CLAIM';
            o.current_worker = undefined;
            o.updated_at = nowIso;
          }
        }
        return hydrated;
      } catch (err) {
        console.error('[MongoDB recoverStuckOrderToPendingClaim error]:', err);
        return null;
      }
    }

    for (const o of mockStore.orders.values()) {
      if (o.order_id.toUpperCase() === fresh.order_id.toUpperCase() || o.id === fresh.id) {
        if (
          o.status !== 'PROCESSING' ||
          !o.trx_id ||
          o.current_worker ||
          o.telegram_message_id ||
          isOrderAutoFulfilled(o)
        ) {
          return null;
        }
        o.status = 'PENDING_CLAIM';
        o.current_worker = undefined;
        o.updated_at = nowIso;
        return hydrateOrder(o);
      }
    }
    return null;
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
