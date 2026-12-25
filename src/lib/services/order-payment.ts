import { db } from '../db';
import { isOrderAutoFulfilled } from '../db/repositories/orders';
import { whatsappService, logBotMessageToConversation } from '../whatsapp/service';
import { telegramBot, telegramQueue } from '../telegram/bot';
import {
  sparkClient,
  decomposeSparkPicks,
  buildBadStockRetryPicks
} from '../spark/client';
import { sparkInvoiceService } from './spark-invoice';
import { pinexClient } from '../pinex/client';
import { stripPaymentInfo, getOrderCategoryId } from '../telegram/card-builder';
import { Order } from '@/types';
import { buildStreamingCredsNote, resolveStreamingPresetForOrder } from '../streaming-accounts';

export interface PaymentSuccessParams {
  orderIdCode?: string;
  invoiceId?: string;
  trxId: string;
  paymentMethod: string;
  amount: number;
  customerName?: string;
}

export interface PaymentProcessResult {
  success: boolean;
  alreadyProcessed?: boolean;
  order?: Order;
  message?: string;
  deliveryType?: 'SPARK_AUTO' | 'PINEX_AUTO' | 'STREAMING_AUTO' | 'TELEGRAM_WORKER';
}

declare global {
  // eslint-disable-next-line no-var
  var __wapActivePaymentLocks: Set<string> | undefined;
}

// Cross-chunk concurrency mutex to block identical order fulfillments running simultaneously
const activePaymentLocks: Set<string> =
  globalThis.__wapActivePaymentLocks ||
  (globalThis.__wapActivePaymentLocks = new Set<string>());

// Spark combo, risk-clear, and bad-stock retry jobs can run 1–4 min, so give a 5-minute grace window
export const FULFILLMENT_STALE_GRACE_MS = 300 * 1000;
const MAX_SPARK_BAD_STOCK_RETRIES = 2;

export function isPaymentFulfillmentInFlight(orderIdCode?: string | null): boolean {
  const key = (orderIdCode || '').trim().toUpperCase();
  return Boolean(key && activePaymentLocks.has(key));
}

export const orderPaymentService = {
  /**
   * Process a verified payment from ZiniPay (webhook, redirect verification, or in-bot check)
   */
  async handlePaymentVerified(params: PaymentSuccessParams): Promise<PaymentProcessResult> {
    const { orderIdCode, invoiceId, trxId, paymentMethod, amount } = params;

    console.log(`[OrderPaymentService] Processing payment verification: Order=${orderIdCode || 'N/A'}, Invoice=${invoiceId || 'N/A'}, TrxID=${trxId}, Amount=${amount}, Method=${paymentMethod}`);

    // 1. Locate Order
    let order: Order | null = null;
    if (orderIdCode) {
      order = await db.getOrderByCode(orderIdCode);
    }
    if (!order && invoiceId) {
      order = await db.getOrderByInvoiceId(invoiceId);
    }

    if (!order) {
      console.error(`[OrderPaymentService Error] Order not found for orderId=${orderIdCode}, invoiceId=${invoiceId}`);
      return {
        success: false,
        message: 'Order not found in database.'
      };
    }

    // 2. In-process Mutex Lock: Block concurrent executions for the same order
    const lockKey = order.order_id.toUpperCase();
    if (activePaymentLocks.has(lockKey)) {
      console.log(`[OrderPaymentService Lock] Order #${order.order_id} fulfillment is already running. Skipping duplicate call.`);
      return {
        success: true,
        alreadyProcessed: true,
        order,
        message: `Order #${order.order_id} fulfillment is already in progress.`
      };
    }
    activePaymentLocks.add(lockKey);

    try {
      // Re-read fresh order state inside the mutex so concurrent completions are always visible
      order = (await db.getOrderByCode(order.order_id)) || order;

      // 3. Idempotency Check: Don't re-fulfill if already delivered or auto-fulfilled
      if (order.status === 'DELIVERED' || isOrderAutoFulfilled(order)) {
        console.log(`[OrderPaymentService Idempotency] Order #${order.order_id} is already ${order.status}/auto-fulfilled. Skipping duplicate.`);
        return {
          success: true,
          alreadyProcessed: true,
          order,
          message: `Order #${order.order_id} is already delivered.`
        };
      }

      // Guard by trx_id — if trx_id is already set, check whether it is already claimed/dispatched
      if (order.trx_id) {
        if (order.current_worker || order.telegram_message_id) {
          console.log(`[OrderPaymentService Idempotency] Order #${order.order_id} already has trx_id=${order.trx_id} and active fulfillment. Skipping duplicate.`);
          return {
            success: true,
            alreadyProcessed: true,
            order,
            message: `Order #${order.order_id} payment already recorded.`
          };
        }

        const lastTouchMs = new Date(order.updated_at || order.created_at).getTime();
        const withinGraceWindow =
          order.status === 'PROCESSING' &&
          Number.isFinite(lastTouchMs) &&
          Date.now() - lastTouchMs < FULFILLMENT_STALE_GRACE_MS;

        if (withinGraceWindow) {
          console.log(`[OrderPaymentService Idempotency] Order #${order.order_id} is within ${FULFILLMENT_STALE_GRACE_MS / 1000}s fulfillment grace window. Skipping duplicate.`);
          return {
            success: true,
            alreadyProcessed: true,
            order,
            message: `Order #${order.order_id} fulfillment is currently in progress.`
          };
        }

        // Self-Healing: Atomically verify order is genuinely stuck (never DELIVERED / auto-fulfilled) before dispatching
        const recovered = await db.recoverStuckOrderToPendingClaim(order.order_id, FULFILLMENT_STALE_GRACE_MS);
        if (!recovered) {
          const latest = (await db.getOrderByCode(order.order_id)) || order;
          console.log(`[OrderPaymentService Idempotency] Order #${latest.order_id} is no longer eligible for recovery (status=${latest.status}). Skipping Telegram dispatch.`);
          return {
            success: true,
            alreadyProcessed: true,
            order: latest,
            message: `Order #${latest.order_id} already handled.`
          };
        }

        console.warn(`[OrderPaymentService Healing] Order #${recovered.order_id} has trx_id=${recovered.trx_id} but is unassigned and undispatched! Dispatching to Telegram staff queue...`);
        await telegramQueue.enqueueOrder(recovered);
        return {
          success: true,
          order: recovered,
          deliveryType: 'TELEGRAM_WORKER',
          message: `Order #${recovered.order_id} recovered and dispatched to Telegram staff.`
        };
      }

      // 4. Atomically update payment and transition status to PROCESSING in Database
      const updateRes = await db.updateOrderPaymentSuccess(order.order_id, {
        trxId: trxId || 'ZINIPAY_VERIFIED',
        paymentMethod: paymentMethod || 'bKash',
        invoiceId: invoiceId || order.invoice_id,
        amount: amount || order.total_amount
      });

      // If DB atomic update says already processed, bail out early — no duplicate fulfillment
      if (updateRes.alreadyProcessed || !updateRes.success) {
        console.log(`[OrderPaymentService] DB atomic guard: Order #${order.order_id} already processed. Skipping.`);
        return {
          success: true,
          alreadyProcessed: true,
          order: updateRes.order || order,
          message: `Order #${order.order_id} payment already recorded (atomic guard).`
        };
      }

      if (updateRes.order) {
        order = updateRes.order;
      }

    const phone = order.delivery_phone;
    const playerUid = order.player_uid || order.delivery_address?.name || 'N/A';
    const firstItem = order.items?.[0];
    const productName = firstItem?.product_name || 'Game Package';

    // Free the customer session from AWAITING_PAYMENT immediately upon payment verification
    if (phone) {
      try {
        const conv = await db.getOrCreateConversation(phone);
        if (conv?.id) {
          db.clearSessionDraft(conv.id, order.order_id);
          db.setSessionState(conv.id, { step: 'IDLE' });
        }
      } catch (convErr) {
        console.warn('[OrderPaymentService Conversation Reset Warning]:', convErr);
      }
    }

    // Send immediate Payment Receipt to customer on WhatsApp
    const paymentReceiptMsg = 
`✅ *পেমেন্ট সফলভাবে গৃহীত হয়েছে! / Payment Received!*

📦 *অর্ডার আইডি:* \`#${order.order_id}\`
💰 *পরিশোধিত টাকা:* *৳${amount || order.total_amount} Tk*
💳 *পেমেন্ট মাধ্যম:* *${paymentMethod.toUpperCase()} (স্বয়ংক্রিয় গেটওয়ে)*
🧾 *TrxID:* \`${trxId}\`

⚡ আপনার অর্ডারটি এখন ডেলিভারির জন্য প্রসেস হচ্ছে...`;

    await whatsappService.sendMessage(phone, paymentReceiptMsg);
    await logBotMessageToConversation(phone, paymentReceiptMsg, {
      type: 'PAYMENT_RECEIPT',
      orderId: order.order_id,
      amount: amount || order.total_amount,
      trxId
    });

    // 4. Automated Fulfillment Engine

    // Refresh runtime settings so admin toggle changes reflect across all Next.js chunks
    await db.initSettings(true);

    // A. PUBG Mobile UID -> Spark Auto-Redemption (supports single & combo orders in one job)
    // Category snapshotted at order creation is authoritative; text is only a legacy fallback.
    const storedCategoryId = getOrderCategoryId(order);
    const rawOrderContext = `${stripPaymentInfo(order.customer_notes || '')} ${productName}`.toLowerCase();
    const isNonUidPubgOrOther =
      rawOrderContext.includes('qr') ||
      rawOrderContext.includes('login') ||
      rawOrderContext.includes('korean') ||
      rawOrderContext.includes('pubg_kr') ||
      rawOrderContext.includes('kr uc') ||
      rawOrderContext.includes('subscription') ||
      rawOrderContext.includes('prime') ||
      rawOrderContext.includes('growth') ||
      rawOrderContext.includes('free fire') ||
      rawOrderContext.includes('diamond');

    // Per-package override takes priority over the global PUBG auto-fulfill toggle.
    // undefined override = inherit the global setting; true/false = force this package.
    let orderedPackage = firstItem?.product_id
      ? await db.getProductById(firstItem.product_id, true)
      : null;

    if (!orderedPackage && !storedCategoryId && !isNonUidPubgOrOther) {
      const pubgUidPackages = await db.getProductsByCategory('game_pubg_uid', true, true);
      const parenPkgName = productName.match(/\(([^)]+)\)\s*$/)?.[1]?.trim().toLowerCase();
      if (parenPkgName) {
        orderedPackage =
          pubgUidPackages.find(p => p.name.trim().toLowerCase() === parenPkgName) || null;
      }
    }

    const isPubgUid = orderedPackage
      ? orderedPackage.categoryId === 'game_pubg_uid'
      : storedCategoryId
      ? storedCategoryId === 'game_pubg_uid'
      : (rawOrderContext.includes('pubg') || rawOrderContext.includes('uc')) && !isNonUidPubgOrOther;

    const autoOverride = orderedPackage?.kokosAutoFulfill;
    const globalAutoSetting = db.isKokosAutoFulfillEnabled();
    const isSparkEnabledForPackage =
      autoOverride !== undefined ? autoOverride : globalAutoSetting;
    const isSparkConfigured = sparkClient.isConfigured();
    const isSparkEnabled = isSparkEnabledForPackage && isSparkConfigured;

    console.log(`[Spark Debug] Order #${order.order_id} | isPubgUid=${isPubgUid} | product_id=${firstItem?.product_id || 'MISSING'} | product_name=${productName} | playerUid=${playerUid} | packageFound=${!!orderedPackage} | override=${autoOverride} | globalSetting=${globalAutoSetting} | isEnabledForPkg=${isSparkEnabledForPackage} | isConfigured=${isSparkConfigured} | FINAL isSparkEnabled=${isSparkEnabled}`);

    if (isPubgUid && isSparkEnabled) {
      const amountUcMatch = orderedPackage?.amount?.match(/(\d+)\s*uc/i)?.[1];
      const amountNumMatch = orderedPackage?.amount?.match(/\d+/)?.[0];
      const ucNumMatch = (firstItem?.product_name || productName).match(/(\d+)\s*uc/i)?.[1];
      const fallbackNumMatch = (firstItem?.product_name || productName).match(/\d+/)?.[0];
      const denominationStr = amountUcMatch || amountNumMatch || ucNumMatch || fallbackNumMatch;
      const denomination = denominationStr ? parseInt(denominationStr, 10) : null;
      const decomposed = denomination ? decomposeSparkPicks(denomination) : null;

      console.log(`[Spark Debug] denomination=${denomination} | picks=${JSON.stringify(decomposed?.picks || null)} | playerUid=${playerUid} | willAttemptRedeem=${!!(decomposed && playerUid && playerUid !== 'N/A')}`);

      if (decomposed && playerUid && playerUid !== 'N/A') {
        // Pre-redemption guard: Check fresh DB state to ensure UC was not already fulfilled
        const currentOrderFresh = await db.getOrderByCode(order.order_id);
        const freshNotes = currentOrderFresh?.customer_notes || '';
        const alreadyAutoRedeemed =
          currentOrderFresh?.status === 'DELIVERED' ||
          isOrderAutoFulfilled(currentOrderFresh) ||
          freshNotes.includes('Spark Auto-Fulfilled') ||
          freshNotes.includes('Partial Spark Auto-Fulfilled') ||
          freshNotes.includes('Spark Job') ||
          freshNotes.includes('Kokos Receipt') ||
          freshNotes.includes('Kokos Auto-Fulfilled') ||
          freshNotes.includes('Partial Kokos Auto-Fulfilled');

        if (alreadyAutoRedeemed) {
          console.log(`[Spark Auto-Fulfill] Order #${order.order_id} already has a PUBG auto-redemption. Skipping duplicate redeem.`);
          return {
            success: true,
            alreadyProcessed: true,
            order: currentOrderFresh || order,
            deliveryType: 'SPARK_AUTO',
            message: 'PUBG UC already redeemed via Spark.'
          };
        }

        // Pre-check stock & daily quota in parallel before queueing any job (0 quota cost)
        const [stockRes, quotaRes] = await Promise.all([
          sparkClient.getStockSummary(),
          sparkClient.getQuota()
        ]);

        let canSubmitSpark = true;

        if (!stockRes.success || !stockRes.inventory) {
          canSubmitSpark = false;
          console.warn(`[Spark Auto-Fulfill] Stock pre-check failed for ${denomination} UC (${stockRes.error || 'no inventory'}). Falling back to Telegram staff queue.`);
        } else {
          for (const [denom, need] of Object.entries(decomposed.picks)) {
            const available = Number(stockRes.inventory[denom] ?? 0);
            if (!Number.isFinite(available) || available < need) {
              canSubmitSpark = false;
              console.warn(`[Spark Auto-Fulfill] Insufficient Spark stock for ${denomination} UC (need ${need}x ${denom} UC, have ${available}). Falling back to Telegram staff queue.`);
              break;
            }
          }
        }

        if (canSubmitSpark && quotaRes.success && typeof quotaRes.totalLeftApprox === 'number') {
          if (quotaRes.totalLeftApprox < decomposed.totalCodes) {
            canSubmitSpark = false;
            console.warn(`[Spark Auto-Fulfill] Insufficient Spark daily quota for ${denomination} UC (need ${decomposed.totalCodes} req, have ${quotaRes.totalLeftApprox}). Falling back to Telegram staff queue.`);
          }
        }

        if (canSubmitSpark) {
          console.log(`[Spark Auto-Fulfill] Submitting single Spark job for ${denomination} UC (${JSON.stringify(decomposed.picks)}) -> Player ${playerUid}...`);

          let sparkResult = await sparkClient.redeemFromStock(playerUid, decomposed.picks);

          console.log(`[Spark Debug] redeemFromStock result: status=${sparkResult.status} | jobId=${sparkResult.jobId || 'NONE'} | redeemedUc=${sparkResult.redeemedUc}/${sparkResult.totalRequestedUc} | orders=${JSON.stringify(sparkResult.orderNumbers)} | error=${sparkResult.error || 'NONE'}`);

          // Auto-retry ONLY failed bad-stock vouchers (e.g. REDEEM_CODE_ALREADY_USED, which Spark auto-removes)
          // so stale stock codes don't cause unnecessary Telegram escalations when fresh stock is available.
          for (let retryAttempt = 1; retryAttempt <= MAX_SPARK_BAD_STOCK_RETRIES && sparkResult.status !== 'FULL_SUCCESS'; retryAttempt++) {
            const retryPlan = buildBadStockRetryPicks(sparkResult.failedRows);
            if (!retryPlan) break;

            const [retryStock, retryQuota] = await Promise.all([
              sparkClient.getStockSummary(),
              sparkClient.getQuota()
            ]);

            let canRetry = Boolean(retryStock.success && retryStock.inventory);
            if (canRetry && retryStock.inventory) {
              for (const [denom, need] of Object.entries(retryPlan.picks)) {
                const avail = Number(retryStock.inventory[denom] ?? 0);
                if (!Number.isFinite(avail) || avail < need) {
                  canRetry = false;
                  console.warn(`[Spark Auto-Retry ${retryAttempt}] Insufficient fresh stock for ${denom} UC (need ${need}, have ${avail}). Stopping retry.`);
                  break;
                }
              }
            }
            if (canRetry && retryQuota.success && typeof retryQuota.totalLeftApprox === 'number' && retryQuota.totalLeftApprox < retryPlan.totalCodes) {
              canRetry = false;
              console.warn(`[Spark Auto-Retry ${retryAttempt}] Insufficient Spark quota (need ${retryPlan.totalCodes}, have ${retryQuota.totalLeftApprox}). Stopping retry.`);
            }
            if (!canRetry) break;

            console.log(`[Spark Auto-Retry ${retryAttempt}/${MAX_SPARK_BAD_STOCK_RETRIES}] Retrying bad stock vouchers ${JSON.stringify(retryPlan.picks)} for Order #${order.order_id} -> Player ${playerUid}...`);
            const retryRes = await sparkClient.redeemFromStock(playerUid, retryPlan.picks);

            const mergedSucceeded = [...sparkResult.succeededRows, ...retryRes.succeededRows];
            const mergedOrderNumbers = [...sparkResult.orderNumbers, ...retryRes.orderNumbers];
            const mergedJobIds = [
              ...(sparkResult.jobIds || (sparkResult.jobId ? [sparkResult.jobId] : [])),
              ...(retryRes.jobIds || (retryRes.jobId ? [retryRes.jobId] : []))
            ];
            const mergedRedeemedUc = sparkResult.redeemedUc + retryRes.redeemedUc;
            const mergedTookMs = sparkResult.tookMs + retryRes.tookMs;
            const mergedPlayerName = sparkResult.playerName || retryRes.playerName;
            const remainingFailed = retryRes.failedRows;

            const isNowFull =
              mergedSucceeded.length === decomposed.totalCodes &&
              remainingFailed.length === 0 &&
              retryRes.status === 'FULL_SUCCESS';

            sparkResult = {
              status: isNowFull
                ? 'FULL_SUCCESS'
                : mergedSucceeded.length > 0
                ? 'PARTIAL_SUCCESS'
                : 'FAILED',
              jobId: sparkResult.jobId || retryRes.jobId,
              jobIds: mergedJobIds,
              playerName: mergedPlayerName,
              redeemedUc: isNowFull ? (denomination || mergedRedeemedUc) : mergedRedeemedUc,
              totalRequestedUc: sparkResult.totalRequestedUc,
              succeededRows: mergedSucceeded,
              failedRows: remainingFailed,
              orderNumbers: mergedOrderNumbers,
              tookMs: mergedTookMs,
              ...(isNowFull ? {} : { error: retryRes.error || sparkResult.error })
            };

            console.log(`[Spark Auto-Retry ${retryAttempt}] Merged outcome: status=${sparkResult.status} | redeemedUc=${sparkResult.redeemedUc}/${sparkResult.totalRequestedUc} | jobs=${mergedJobIds.join(',')} | orders=${JSON.stringify(mergedOrderNumbers)}`);
          }

          if (sparkResult.status === 'FULL_SUCCESS') {
            const jobRef = sparkResult.jobIds && sparkResult.jobIds.length > 1
              ? sparkResult.jobIds.join(', ')
              : (sparkResult.jobId || 'N/A');
            const orderRef = sparkResult.orderNumbers.length > 0
              ? sparkResult.orderNumbers.join(', ')
              : (sparkResult.jobId || 'SPARK');
            const playerName = sparkResult.playerName || playerUid;
            console.log(`[Spark Auto-Fulfill Success] Job ${jobRef} (${orderRef}) delivered in ${sparkResult.tookMs}ms`);

            const deliveredRes = await db.updateOrderStatus(order.order_id, 'DELIVERED', {
              isAdminOverride: true,
              notes: `Spark Auto-Fulfilled | Spark Job: ${jobRef} | Midas Order: ${orderRef} | Player: ${playerName} | Took: ${sparkResult.tookMs}ms | ZiniPay Trx: ${trxId}`
            });

            // Persist structured Spark receipt snapshot so invoice image can be sent & resent anytime
            const sparkReceipt = sparkInvoiceService.buildSparkOrderReceipt(
              denomination || sparkResult.redeemedUc,
              playerUid,
              sparkResult
            );
            const savedOrder = await db.saveOrderSparkReceipt(order.order_id, sparkReceipt);
            const deliveredOrder = savedOrder || deliveredRes.order || (await db.getOrderByCode(order.order_id)) || order;

            const deliveryMsg =
`🎉 *PUBG Mobile UC টপ-আপ সফলভাবে সম্পন্ন হয়েছে!*

🎮 *সার্ভিস:* PUBG Mobile (UID Top-Up)
👤 *Player Name:* \`${sparkResult.playerName || 'In-Game Player'}\`
🆔 *Player ID:* \`${playerUid}\`
💎 *পরিমাণ:* *${denomination} UC*
🧾 *Midasbuy Order:* \`${orderRef}\`
⏱️ *ডেলিভারি সময়:* ${((sparkResult.tookMs || 0) / 1000).toFixed(1)} সেকেন্ড
💰 *অর্ডার আইডি:* \`#${order.order_id}\`

আপনার অ্যাকাউন্টে UC যোগ হয়ে গেছে। ধন্যবাদ সাথে থাকার জন্য! ❤️`;

            const buttons = [
              { id: 'btn_main_menu', title: '🎮 নতুন অর্ডার করুন' },
              { id: `track:${order.order_id}`, title: '📦 অর্ডার বিস্তারিত' }
            ];

            await whatsappService.sendInteractiveButtons(phone, deliveryMsg, buttons, 'টপ-আপ ডেলিভারি সম্পন্ন');
            await logBotMessageToConversation(phone, deliveryMsg, {
              type: 'SPARK_DELIVERED',
              orderId: order.order_id,
              sparkJobId: sparkResult.jobId,
              midasOrders: sparkResult.orderNumbers,
              playerUid,
              denomination
            });

            // Automatically send Midasbuy ORDER DETAILS invoice image(s) on WhatsApp (non-blocking for order status)
            try {
              const invSendRes = await sparkInvoiceService.sendSparkInvoicesToCustomer(deliveredOrder);
              console.log(`[Spark Auto-Fulfill Invoice] Order #${order.order_id}: sent ${invSendRes.sentCount}/${invSendRes.totalRows} (${invSendRes.sources.join(', ')})`);
            } catch (invErr) {
              console.error(`[Spark Auto-Fulfill Invoice Error] Order #${order.order_id}:`, invErr);
            }

            return {
              success: true,
              order: deliveredOrder,
              deliveryType: 'SPARK_AUTO',
              message: 'PUBG UC auto-delivered via Spark.'
            };
          } else if (sparkResult.status === 'PARTIAL_SUCCESS') {
            const redeemedUc = sparkResult.redeemedUc;
            const remainingUc = Math.max(0, (denomination || sparkResult.totalRequestedUc) - redeemedUc);
            const partialOrders = sparkResult.orderNumbers.join(', ') || sparkResult.jobId || 'N/A';
            console.error(`[Spark Auto-Fulfill Partial Failure] Job ${sparkResult.jobId}: Redeemed ${redeemedUc}/${denomination} UC (${partialOrders}), remaining ${remainingUc} UC failed (${sparkResult.error}). Escalating to Telegram staff.`);

            await db.updateOrderStatus(order.order_id, 'PENDING_CLAIM', {
              isAdminOverride: true,
              notes: `Partial Spark Auto-Fulfilled: ${redeemedUc}/${denomination} UC (Spark Job: ${sparkResult.jobId || 'N/A'} | Midas Orders: ${partialOrders}) | Remaining ${remainingUc} UC needs manual top-up | Error: ${sparkResult.error || 'partial failure'}`
            });
            order = (await db.getOrderByCode(order.order_id)) || order;
          } else {
            console.warn(`[Spark Auto-Fulfill Warning]: Spark failed (Job ${sparkResult.jobId || 'N/A'}), falling back to Telegram staff queue: ${sparkResult.error}`);
          }
        }
      }
    } else if (isPubgUid && !isSparkEnabled) {
      console.log(`[Spark Debug] SKIPPED auto-fulfill for PUBG order #${order.order_id}: Spark not enabled (override=${autoOverride}, global=${globalAutoSetting}, configured=${isSparkConfigured})`);
    } else if (!isPubgUid) {
      console.log(`[Spark Debug] SKIPPED: Order #${order.order_id} not detected as PUBG UID (productName="${productName}", notes="${(order.customer_notes || '').substring(0, 80)}...")`);
    }

    // B. Free Fire UID -> Pinex Auto-Redemption
    const productId = firstItem?.product_id || '';
    const notesAndName = `${order.customer_notes || ''} ${productName}`.toLowerCase();
    const isFreeFire =
      productId.startsWith('pkg_ff_') ||
      productId.startsWith('game_ff') ||
      orderedPackage?.categoryId === 'game_ff' ||
      notesAndName.includes('free fire') ||
      notesAndName.includes('diamond');

    const isPinexEnabled = db.isPinexAutoFulfillEnabled() && pinexClient.isConfigured();

    if (isFreeFire && isPinexEnabled) {
      if (playerUid && playerUid !== 'N/A') {
        console.log(`[Pinex Auto-Fulfill] Redeeming Free Fire package ${productId || productName} for Player ${playerUid}...`);

        const pinexResult = await pinexClient.autoRedeemFreeFire({
          playerId: playerUid,
          packageNameOrAmount: firstItem?.product_name || productName,
          packageId: productId,
          orderId: order.order_id
        });

        if (pinexResult.success) {
          console.log(`[Pinex Auto-Fulfill Success] Free Fire Order #${order.order_id} delivered.`);

          const pinexDeliveredRes = await db.updateOrderStatus(order.order_id, 'DELIVERED', {
            isAdminOverride: true,
            notes: `Pinex Auto-Fulfilled | TRX: ${pinexResult.trxIdOrContent || 'COMPLETED'} | Player: ${pinexResult.nickname || playerUid} | ZiniPay: ${trxId}`
          });
          const pinexDeliveredOrder = pinexDeliveredRes.order || (await db.getOrderByCode(order.order_id)) || order;

          const deliveryMsg = 
`🎉 *Free Fire ডায়মন্ড টপ-আপ সফলভাবে সম্পন্ন হয়েছে!*

🔥 *সার্ভিস:* Free Fire (Direct UID Top-Up)
👤 *Player Name:* \`${pinexResult.nickname || 'In-Game Player'}\`
🆔 *Player UID:* \`${playerUid}\`
💎 *প্যাকেজ:* *${firstItem?.product_name || productName}*
🧾 *Pinex TRX ID:* \`${pinexResult.trxIdOrContent || 'COMPLETED'}\`
💰 *অর্ডার আইডি:* \`#${order.order_id}\`

আপনার অ্যাকাউন্টে ডায়মন্ড যোগ হয়ে গেছে। ধন্যবাদ সাথে থাকার জন্য! ❤️`;

          const buttons = [
            { id: 'btn_main_menu', title: '🎮 নতুন অর্ডার করুন' },
            { id: `track:${order.order_id}`, title: '📦 অর্ডার বিস্তারিত' }
          ];

          await whatsappService.sendInteractiveButtons(phone, deliveryMsg, buttons, 'টপ-আপ ডেলিভারি সম্পন্ন');
          await logBotMessageToConversation(phone, deliveryMsg, {
            type: 'PINEX_DELIVERED',
            orderId: order.order_id,
            trxId: pinexResult.trxIdOrContent,
            playerUid
          });

          return {
            success: true,
            order: pinexDeliveredOrder,
            deliveryType: 'PINEX_AUTO',
            message: 'Free Fire Diamonds auto-delivered via Pinex.'
          };
        } else {
          console.warn('[Pinex Auto-Fulfill Warning]: Pinex auto-delivery failed/pending, falling back to Telegram staff queue:', pinexResult.status);
        }
      }
    }

    // C. Netflix / Crunchyroll — preset account auto-delivery (set on Pricing → package)
    const streamingPreset = await resolveStreamingPresetForOrder(order);

    if (streamingPreset) {
      const { service, creds: presetCreds } = streamingPreset;
      const credsNote = buildStreamingCredsNote(service, presetCreds);
      const paymentNote = `Payment Verified via ZiniPay (${paymentMethod} | TXN: ${trxId})`;
      const combinedNotes = `${paymentNote} | ${credsNote}`;

      if (service === 'netflix') {
        // Netflix: PENDING_CLAIM → worker claims for OTP/code support
        await db.updateOrderStatus(order.order_id, 'PENDING_CLAIM', {
          isAdminOverride: true,
          notes: combinedNotes
        });

        await whatsappService.sendNetflixAccountInfo(
          phone,
          order.order_id,
          presetCreds.email,
          presetCreds.password,
          presetCreds.pin,
          presetCreds.profileName,
          firstItem?.product_name
        );

        const refreshedOrder = (await db.getOrderByCode(order.order_id)) || order;

        try {
          const dispatchRes = await telegramQueue.enqueueOrder(refreshedOrder);
          console.log(`[OrderPaymentService] Netflix auto-account dispatch for #${refreshedOrder.order_id}:`, dispatchRes);
        } catch (tgErr) {
          console.error('[OrderPaymentService Netflix Telegram Dispatch Error]:', tgErr);
        }

        return {
          success: true,
          order: refreshedOrder,
          deliveryType: 'STREAMING_AUTO',
          message: 'Netflix preset account delivered on WhatsApp; Telegram notified for OTP support.'
        };
      } else {
        // Crunchyroll: fully auto-deliver → DELIVERED, no TG claim needed
        await whatsappService.sendCrunchyrollAccountInfo(
          phone,
          order.order_id,
          presetCreds.email,
          presetCreds.password,
          presetCreds.profileName
        );

        await db.updateOrderStatus(order.order_id, 'DELIVERED', {
          isAdminOverride: true,
          notes: `Auto-Delivered (Crunchyroll Preset) | ${combinedNotes}`
        });

        const refreshedOrder = (await db.getOrderByCode(order.order_id)) || order;

        // Send order completion message to customer
        await whatsappService.sendOrderDeliveredNotification(refreshedOrder);

        // Notify TG with a completed card (informational only, no claim buttons)
        try {
          const queueCount = await db.getUndispatchedQueueCount();
          const dispatchRes = await telegramBot.dispatchNewOrder(refreshedOrder, queueCount, { allowDelivered: true });
          console.log(`[OrderPaymentService] Crunchyroll auto-delivered #${refreshedOrder.order_id}:`, dispatchRes);
        } catch (tgErr) {
          console.error('[OrderPaymentService Crunchyroll Telegram Dispatch Error]:', tgErr);
        }

        return {
          success: true,
          order: refreshedOrder,
          deliveryType: 'STREAMING_AUTO',
          message: 'Crunchyroll preset account auto-delivered; order completed.'
        };
      }
    }

    // D. Default: Manual Service (PUBG QR/Login, eFootball, Movie Subscriptions, or Auto-Fulfill Fallback)
    // Update order status to PENDING_CLAIM and dispatch to Telegram Worker Group
    await db.updateOrderStatus(order.order_id, 'PENDING_CLAIM', {
      isAdminOverride: true,
      notes: `Payment Verified via ZiniPay (${paymentMethod} | TXN: ${trxId})`
    });

    const refreshedOrder = (await db.getOrderByCode(order.order_id)) || order;

    // Dispatch via FIFO Queue to Telegram Worker Group so staff can claim and fulfill!
    try {
      const dispatchRes = await telegramQueue.enqueueOrder(refreshedOrder);
      console.log(`[OrderPaymentService] Telegram Queue Dispatch Result for #${refreshedOrder.order_id}:`, dispatchRes);
    } catch (tgErr) {
      console.error('[OrderPaymentService Telegram Dispatch Error]:', tgErr);
    }

    // Send structured order confirmation to customer
    await whatsappService.sendOrderConfirmation(refreshedOrder);

    return {
      success: true,
      order: refreshedOrder,
      deliveryType: 'TELEGRAM_WORKER',
      message: 'Order dispatched to Telegram staff queue with verified payment.'
    };
    } finally {
      // Release in-process mutex after 5 seconds
      setTimeout(() => {
        activePaymentLocks.delete(lockKey);
      }, 5000);
    }
  }
};
