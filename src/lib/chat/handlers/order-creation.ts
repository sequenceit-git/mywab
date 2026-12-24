import { db } from '../../db';
import { whatsappService } from '../../whatsapp/service';
import { zinipayClient } from '../../zinipay/client';
import { sparkClient } from '../../spark/client';
import { env } from '../../config/env';
import { extractCleanUid, getAccountFieldInfo, isRefusalOrCancellation, isGreetingOrMenu } from '../input-parser';
import { ConversationSessionState } from '@/types';
import { sendWelcomeAndGameList, sendCategoryUnavailableNotice } from './catalog-navigation';
import { handleCancellation } from './info-handlers';

/** Games whose UIDs should be validated via Spark /v1/player/lookup before proceeding to payment */
const SPARK_VALIDATED_GAMES = new Set(['pubg_uid']);

/**
 * Step 3 -> Step 4: Validate UID input and display Payment summary + 1-Tap Method Selection Buttons
 */
export async function handleUidInput(
  phone: string,
  conversationId: string,
  rawText: string,
  session: ConversationSessionState,
  userId?: string
): Promise<void> {
  if (isRefusalOrCancellation(rawText)) {
    await handleCancellation(phone, conversationId);
    return;
  }

  if (isGreetingOrMenu(rawText)) {
    await sendWelcomeAndGameList(phone, conversationId);
    return;
  }

  const cleanUid = extractCleanUid(rawText, session.draftOrder.selectedGame || session.draftOrder.selectedGameLabel);

  if (!cleanUid || cleanUid.length < 2) {
    const gameLabel = session.draftOrder.selectedGameLabel || 'গেম';
    const accountInfo = getAccountFieldInfo('', gameLabel);
    const buttons = [
      { id: 'btn_main_menu', title: '🔙 মেইন মেনু' }
    ];
    await whatsappService.sendInteractiveButtons(
      phone,
      `⚠️ আপনার প্রদানকৃত *${accountInfo.labelBn}* তথ্যটি সঠিক মনে হচ্ছে না।\n\nঅনুগ্রহ করে আপনার সঠিক ${accountInfo.labelBn} লিখে পাঠান (অথবা অন্য সার্ভিস দেখতে নিচে মেইন মেনু সিলেক্ট করুন):`,
      buttons,
      'সঠিক তথ্য দিন'
    );
    return;
  }

  // --- Spark UID Validation for PUBG UID orders ---
  const selectedGame = session.draftOrder.selectedGame || '';
  const shouldValidateViaSpark = SPARK_VALIDATED_GAMES.has(selectedGame) && sparkClient.isConfigured();

  let validatedPlayerName: string | undefined;

  if (shouldValidateViaSpark) {
    await whatsappService.sendMessage(phone, `⏳ *Player UID যাচাই করা হচ্ছে...* অনুগ্রহ করে কিছুক্ষণ অপেক্ষা করুন।`);

    const lookupResult = await sparkClient.lookupPlayer(cleanUid);

    if (!lookupResult.success) {
      if (lookupResult.errorCode === 'PLAYER_BANNED') {
        console.log(`[UID Validation] Spark reported PLAYER_BANNED for UID ${cleanUid}`);
        await whatsappService.sendInteractiveButtons(
          phone,
          `🚫 *এই PUBG অ্যাকাউন্টটি রেস্ট্রিক্টেড / ব্যানড!*\n\nUID \`${cleanUid}\` অ্যাকাউন্টে UC টপ-আপ করা সম্ভব নয়। অনুগ্রহ করে অন্য একটি সঠিক *Player UID* দিন:`,
          [{ id: 'btn_main_menu', title: '🔙 মেইন মেনু' }],
          'অ্যাকাউন্ট রেস্ট্রিক্টেড'
        );
        return;
      }

      if (!lookupResult.isTransient) {
        console.log(`[UID Validation] Spark rejected UID ${cleanUid} (${lookupResult.errorCode}): ${lookupResult.error || 'not found'}`);
        await whatsappService.sendInteractiveButtons(
          phone,
          `❌ *Player UID সঠিক নয়!*\n\nআপনার প্রদানকৃত UID \`${cleanUid}\` দিয়ে কোনো PUBG Mobile প্লেয়ার খুঁজে পাওয়া যায়নি।\n\n⚠️ অনুগ্রহ করে আপনার সঠিক *Player UID* আবার লিখে পাঠান:`,
          [{ id: 'btn_main_menu', title: '🔙 মেইন মেনু' }],
          'সঠিক UID দিন'
        );
        return;
      }

      // Transient upstream/quota/network error — don't falsely tell the customer their UID is invalid
      console.warn(`[UID Validation] Spark transient lookup error for UID ${cleanUid} (${lookupResult.errorCode}: ${lookupResult.error}). Proceeding with checkout.`);
    } else if (lookupResult.playerName) {
      validatedPlayerName = lookupResult.playerName;
      console.log(`[UID Validation] Success: UID=${cleanUid}, Name="${validatedPlayerName}"`);

      // Store validated player name in session for the payment summary
      db.setSessionState(conversationId, {
        step: session.step,
        draftOrder: {
          ...session.draftOrder,
          playerUid: cleanUid,
          playerName: validatedPlayerName
        }
      });
    }
  }

  // Check if this game requires account password after UID/Email (e.g. eFootball Android / iOS)
  const isEfootball = (session.draftOrder.selectedGame || '').includes('efb') ||
                      (session.draftOrder.selectedGameLabel || '').toLowerCase().includes('efootball') ||
                      (session.draftOrder.selectedGame || '').includes('efootball');

  if (isEfootball) {
    db.setSessionState(conversationId, {
      step: 'COLLECTING_PASSWORD',
      draftOrder: {
        ...session.draftOrder,
        playerUid: cleanUid
      }
    });

    const buttons = [
      { id: 'btn_main_menu', title: '🔙 মেইন মেনু' }
    ];

    await whatsappService.sendInteractiveButtons(
      phone,
      `🔐 আপনার *Konami ID* (\`${cleanUid}\`) এর জন্য *অ্যাকাউন্টের পাসওয়ার্ড (Password)* টি লিখে পাঠান:\n\n_(কয়েন টপ-আপের জন্য পাসওয়ার্ড প্রয়োজন, টপ-আপ শেষে প্রয়োজনে পরিবর্তন করে নিতে পারেন)_`,
      buttons,
      'পাসওয়ার্ড দিন'
    );

    await db.addMessage({
      conversationId,
      sender: 'BOT',
      content: `🔐 আপনার Konami ID (${cleanUid}) এর জন্য পাসওয়ার্ড (Password) লিখে পাঠান:`,
      metadata: { step: 'COLLECTING_PASSWORD', playerUid: cleanUid }
    });

    return;
  }

  await proceedToCreateOrderAndPayment(phone, conversationId, cleanUid, '', session, userId, validatedPlayerName);
}

/**
 * Step 3b -> Step 4: Validate account Password input (for eFootball) and proceed to payment
 */
export async function handlePasswordInput(
  phone: string,
  conversationId: string,
  rawText: string,
  session: ConversationSessionState,
  userId?: string
): Promise<void> {
  if (isRefusalOrCancellation(rawText)) {
    await handleCancellation(phone, conversationId);
    return;
  }

  if (isGreetingOrMenu(rawText)) {
    await sendWelcomeAndGameList(phone, conversationId);
    return;
  }

  let password = rawText.trim();
  // Strip conversational prefixes if provided
  password = password
    .replace(/^(?:password|pass|পাসওয়ার্ড|পাসওয়ার্ড\s*হলো|পাসওয়ার্ড\s*হচ্ছে|আমার\s*পাসওয়ার্ড|amar\s*pass(?:word)?)\s*[:=\-#—–]?\s*/i, '')
    .trim();

  if (!password || password.length < 2) {
    const buttons = [
      { id: 'btn_main_menu', title: '🔙 মেইন মেনু' }
    ];
    await whatsappService.sendInteractiveButtons(
      phone,
      `⚠️ অনুগ্রহ করে আপনার Konami অ্যাকাউন্টের সঠিক *পাসওয়ার্ড (Password)* লিখে পাঠান:`,
      buttons,
      'সঠিক পাসওয়ার্ড দিন'
    );
    return;
  }

  const cleanUid = session.draftOrder.playerUid || 'N/A';
  await proceedToCreateOrderAndPayment(phone, conversationId, cleanUid, password, session, userId);
}

/**
 * Helper to create order in database and generate ZiniPay hosted invoice
 */
export async function proceedToCreateOrderAndPayment(
  phone: string,
  conversationId: string,
  cleanUid: string,
  password: string,
  session: ConversationSessionState,
  userId?: string,
  validatedPlayerName?: string
): Promise<void> {
  const item = session.draftOrder.items?.[0];
  const amount = session.draftOrder.totalAmount || item?.unitPrice || 0;
  const gameLabel = session.draftOrder.selectedGameLabel || 'গেম টপ-আপ';
  const pkgName = item?.skuOrName || 'প্যাকেজ';

  // Final mid-checkout guard: block invoice creation if admin paused this category
  await db.initSettings(true);
  const pkgRecord = item?.packageId ? await db.getProductById(item.packageId) : null;
  const categoryKey = pkgRecord?.categoryId || session.draftOrder.selectedGame || '';
  if (categoryKey && !db.isCategoryEnabled(categoryKey)) {
    const pausedCat = db.getCachedCategory(categoryKey);
    await sendCategoryUnavailableNotice(phone, conversationId, pausedCat || gameLabel);
    return;
  }

  const accountInfo = getAccountFieldInfo(cleanUid, gameLabel);
  const effectiveUserId = userId || (await db.getOrCreateUser(phone)).id;

  const passwordNote = password ? ` | Password: ${password}` : '';
  const playerNameNote = validatedPlayerName ? ` | PlayerName: ${validatedPlayerName}` : '';

  try {
    // 1. Create order in Database with PENDING_PAYMENT
    const pendingOrder = await db.createOrder({
      userId: effectiveUserId,
      deliveryPhone: phone,
      playerUid: cleanUid,
      paymentMethod: 'ZINIPAY',
      status: 'PENDING_PAYMENT',
      items: [
        {
          product_id: item?.packageId,
          product_name: `${gameLabel} (${pkgName})`,
          category_id: categoryKey ? db.resolveCategoryId(categoryKey) : null,
          unit_price: amount,
          quantity: 1
        }
      ],
      customerNotes: `State Bot Order | Game: ${gameLabel} | ${accountInfo.labelEn}: ${cleanUid}${playerNameNote}${passwordNote} | Mode: Auto ZiniPay`
    });

    // 2. Create Hosted Invoice via ZiniPay API
    const invoiceRes = await zinipayClient.createInvoice({
      amount,
      cus_name: validatedPlayerName ? `${validatedPlayerName} (${cleanUid})` : `Player ${cleanUid}`,
      cus_email: `customer_${phone.replace(/\D/g, '') || 'guest'}@dsdukan.cloud`,
      metadata: {
        order_id: pendingOrder.order_id,
        customer_phone: phone,
        player_uid: cleanUid,
        password: password || undefined,
        service: gameLabel,
        package: pkgName
      },
      redirect_url: `${env.app.url}/payment/success?order_id=${pendingOrder.order_id}`,
      cancel_url: `${env.app.url}/payment/cancel`
    });

    if (invoiceRes.status && invoiceRes.payment_url) {
      await db.attachInvoiceToOrder(
        pendingOrder.order_id,
        invoiceRes.invoice_id || '',
        invoiceRes.payment_url
      );

      db.setSessionState(conversationId, {
        step: 'AWAITING_PAYMENT',
        draftOrder: {
          ...session.draftOrder,
          playerUid: cleanUid,
          accountPassword: password || undefined,
          pendingOrderId: pendingOrder.order_id,
          invoiceId: invoiceRes.invoice_id,
          paymentUrl: invoiceRes.payment_url
        }
      });

      await whatsappService.sendPaymentInvoicePrompt({
        toPhone: phone,
        orderIdCode: pendingOrder.order_id,
        paymentUrl: invoiceRes.payment_url,
        amount,
        gameLabel,
        packageName: pkgName,
        playerUid: cleanUid,
        accountLabelBn: accountInfo.labelBn,
        playerName: validatedPlayerName
      });

      await db.addMessage({
        conversationId,
        sender: 'BOT',
        content: `⚡ পেমেন্ট লিংক তৈরি হয়েছে: ${invoiceRes.payment_url}`,
        metadata: {
          step: 'AWAITING_PAYMENT',
          orderId: pendingOrder.order_id,
          invoiceId: invoiceRes.invoice_id,
          paymentUrl: invoiceRes.payment_url,
          amount
        }
      });

      return;
    } else {
      console.error('[ZiniPay Invoice Error]:', invoiceRes.error);
    }
  } catch (err) {
    console.error('[ZiniPay Creation Exception]:', err);
  }

  // In case of any unexpected gateway communication error, provide instant retry
  db.setSessionState(conversationId, {
    step: 'AWAITING_PAYMENT',
    draftOrder: {
      ...session.draftOrder,
      playerUid: cleanUid,
      accountPassword: password || undefined
    }
  });

  const retryButtons = [
    { id: `retry_pay:${cleanUid}`, title: '🔄 আবার চেষ্টা করুন' },
    { id: 'btn_main_menu', title: '🔙 মেইন মেনু' }
  ];

  await whatsappService.sendInteractiveButtons(
    phone,
    `⚠️ *পেমেন্ট গেটওয়েতে সংযোগ করতে সমস্যা হয়েছে!*\n\n• গেম: *${gameLabel}*\n• প্যাকেজ: *${pkgName}*\n• মূল্য: *৳${amount} Tk*\n\nঅনুগ্রহ করে নিচের বাটনে ক্লিক করে আবার চেষ্টা করুন:`,
    retryButtons,
    'পেমেন্ট লিংক সমস্যা'
  );
}
