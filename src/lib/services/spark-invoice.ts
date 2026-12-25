import type { Order, SparkOrderReceipt, SparkReceiptRowData } from '@/types';
import { db } from '../db';
import {
  sparkClient,
  extractRedeemRows,
  extractRowTotalUc,
  type SparkRedeemOutcome,
  type SparkRedeemRow
} from '../spark/client';
import { getSparkInvoiceImageBuffer } from '../spark/invoice-renderer';
import { whatsappService, logBotMessageToConversation } from '../whatsapp/service';

function normalizeRowToReceiptData(
  row: SparkRedeemRow,
  index: number,
  fallbackPlayerId: string,
  fallbackPlayerName: string
): SparkReceiptRowData {
  const details = row.order_details;
  const orderNumber =
    details?.order_number ||
    details?.cart_order_number ||
    row.order_number ||
    'N/A';

  return {
    result_index: typeof row.result_index === 'number' ? row.result_index : index,
    ...(row.spark_job_id ? { spark_job_id: row.spark_job_id } : {}),
    order_number: String(orderNumber),
    order_time_display: String(details?.order_time_display || ''),
    order_time_unix: typeof details?.order_time_unix === 'number' ? details.order_time_unix : undefined,
    payment: String(details?.payment || 'redeem'),
    status: String(details?.status || 'Success'),
    product: String(details?.product || 'UC'),
    rewards: String(details?.rewards || 'No Rewards'),
    vip_points: Number(details?.vip_points ?? 0),
    price: String(details?.price ?? row.denomination ?? 0),
    player_id: String(details?.player_id || fallbackPlayerId || 'N/A'),
    charac_name: String(details?.charac_name || row.charac_name || fallbackPlayerName || ''),
    cdkey_name: details?.cdkey_name || row.cdkey_name
  };
}

/**
 * Build a storable SparkOrderReceipt from a completed SparkRedeemOutcome
 */
export function buildSparkOrderReceipt(
  totalUc: number,
  playerId: string,
  sparkResult: SparkRedeemOutcome
): SparkOrderReceipt {
  const fallbackName = sparkResult.playerName || '';
  const rows: SparkReceiptRowData[] = sparkResult.succeededRows.map((row, idx) =>
    normalizeRowToReceiptData(row, idx, playerId, fallbackName)
  );

  return {
    job_id: sparkResult.jobId || '',
    total_uc: totalUc || sparkResult.redeemedUc || sparkResult.totalRequestedUc,
    player_id: playerId,
    player_name: fallbackName || rows[0]?.charac_name || '',
    rows,
    invoice_sent_at: null,
    resend_count: 0
  };
}

/**
 * Extract Spark Job ID from legacy order customer_notes (e.g. "Spark Job: 6b17eca7bc04fa2272a07d88")
 */
export function extractSparkJobIdFromNotes(notes?: string | null): string | null {
  if (!notes) return null;
  const match = notes.match(/Spark Job:\s*([a-zA-Z0-9_-]+)/i);
  const jobId = match?.[1]?.trim();
  if (!jobId || jobId.toUpperCase() === 'N/A') return null;
  return jobId;
}

/**
 * Check if an order is eligible for a Spark invoice (has saved receipt OR Spark Job ID in notes)
 */
export function orderHasSparkInvoice(order?: Order | null): boolean {
  if (!order) return false;
  if (order.spark_receipt && Array.isArray(order.spark_receipt.rows) && order.spark_receipt.rows.length > 0) {
    return true;
  }
  return Boolean(extractSparkJobIdFromNotes(order.customer_notes));
}

/**
 * Resolve SparkOrderReceipt for an order:
 * 1) Return saved `order.spark_receipt` if present.
 * 2) Otherwise, backfill from Spark `GET /v1/jobs/{jobId}` using `Spark Job:` in `customer_notes` and persist it.
 */
export async function resolveSparkReceiptForOrder(order: Order): Promise<SparkOrderReceipt | null> {
  if (order.spark_receipt && Array.isArray(order.spark_receipt.rows) && order.spark_receipt.rows.length > 0) {
    return order.spark_receipt;
  }

  const jobId = order.spark_receipt?.job_id || extractSparkJobIdFromNotes(order.customer_notes);
  if (!jobId) return null;

  const jobRes = await sparkClient.getJob(jobId);
  if (!jobRes.success || !jobRes.job || jobRes.job.status !== 'done') {
    return null;
  }

  const allRows = extractRedeemRows(jobRes.job.result);
  const receiptRows: SparkReceiptRowData[] = [];
  const fallbackUid = order.player_uid || String(jobRes.job.payload?.player_id || '');
  let totalUc = 0;

  allRows.forEach((row, originalIndex) => {
    if (row.success) {
      totalUc += extractRowTotalUc(row);
      receiptRows.push(normalizeRowToReceiptData(row, originalIndex, fallbackUid, row.charac_name || ''));
    }
  });

  if (receiptRows.length === 0) return null;

  const backfilled: SparkOrderReceipt = {
    job_id: jobId,
    total_uc: totalUc,
    player_id: fallbackUid || receiptRows[0].player_id,
    player_name: receiptRows[0].charac_name || '',
    rows: receiptRows,
    invoice_sent_at: null,
    resend_count: 0
  };

  await db.saveOrderSparkReceipt(order.order_id, backfilled);
  return backfilled;
}

export interface SendSparkInvoicesResult {
  success: boolean;
  sentCount: number;
  totalRows: number;
  sources: Array<'spark_api' | 'local_fallback'>;
  error?: string;
}

export const sparkInvoiceService = {
  buildSparkOrderReceipt,
  extractSparkJobIdFromNotes,
  orderHasSparkInvoice,
  resolveSparkReceiptForOrder,

  /**
   * Generate and send the Midasbuy ORDER DETAILS invoice PNG(s) to the customer's WhatsApp.
   * Used both automatically on Spark delivery and manually when admin clicks "Resend Invoice".
   */
  async sendSparkInvoicesToCustomer(
    order: Order,
    options?: { isResend?: boolean }
  ): Promise<SendSparkInvoicesResult> {
    const phone = order.delivery_phone;
    if (!phone) {
      return { success: false, sentCount: 0, totalRows: 0, sources: [], error: 'Order has no customer phone number' };
    }

    const receipt = await resolveSparkReceiptForOrder(order);
    if (!receipt || receipt.rows.length === 0) {
      return {
        success: false,
        sentCount: 0,
        totalRows: 0,
        sources: [],
        error: 'No Spark receipt details found for this order'
      };
    }

    let sentCount = 0;
    const sources: Array<'spark_api' | 'local_fallback'> = [];
    let lastError: string | undefined;

    const totalRows = receipt.rows.length;

    for (let i = 0; i < totalRows; i++) {
      const row = receipt.rows[i];
      try {
        const rendered = await getSparkInvoiceImageBuffer(row.spark_job_id || receipt.job_id || undefined, row);
        sources.push(rendered.source);

        const partSuffix = totalRows > 1 ? ` (${i + 1}/${totalRows})` : '';
        const caption = options?.isResend
          ? `🧾 *Order Invoice${partSuffix}* — #${order.order_id}\nOrder No: ${row.order_number}`
          : `🧾 *Top-Up Invoice${partSuffix}* — #${order.order_id}`;

        const filename = `invoice-${order.order_id}${totalRows > 1 ? `-${i + 1}` : ''}.png`;
        const waRes = await whatsappService.sendImage(phone, rendered.buffer, caption, {
          mimeType: 'image/png',
          filename
        });

        if (waRes.success) {
          sentCount++;
        } else {
          lastError = waRes.error || 'WhatsApp image send failed';
          console.error(`[SparkInvoiceService] WhatsApp sendImage failed for #${order.order_id} row ${i}:`, lastError);
        }
      } catch (err: any) {
        lastError = err?.message || String(err);
        console.error(`[SparkInvoiceService] Failed rendering/sending invoice #${order.order_id} row ${i}:`, err);
      }
    }

    if (sentCount > 0) {
      await db.recordSparkInvoiceSent(order.order_id, { isResend: options?.isResend });
      await logBotMessageToConversation(
        phone,
        options?.isResend
          ? `🧾 [Admin Resent Invoice] Sent ${sentCount}/${totalRows} Midasbuy ORDER DETAILS invoice(s) for #${order.order_id}`
          : `🧾 [Auto Invoice] Sent ${sentCount}/${totalRows} Midasbuy ORDER DETAILS invoice(s) for #${order.order_id}`,
        {
          type: options?.isResend ? 'SPARK_INVOICE_RESENT' : 'SPARK_INVOICE_SENT',
          orderId: order.order_id,
          sparkJobId: receipt.job_id,
          sentCount,
          totalRows,
          sources
        }
      );
    }

    return {
      success: sentCount === totalRows,
      sentCount,
      totalRows,
      sources,
      ...(sentCount < totalRows ? { error: lastError || `Sent ${sentCount}/${totalRows} invoices` } : {})
    };
  }
};
