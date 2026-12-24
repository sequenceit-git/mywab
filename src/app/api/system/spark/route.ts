import { NextResponse } from 'next/server';
import { sparkClient } from '@/lib/spark/client';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    await db.initSettings();
    const { searchParams } = new URL(request.url);
    const checkInventory = searchParams.get('inventory') === 'true';
    const includeDiagnostics = searchParams.get('diagnostics') === 'true';

    const isConfigured = sparkClient.isConfigured();
    const isAutoFulfillEnabled = db.isKokosAutoFulfillEnabled();

    let inventory: Record<string, number> | null = null;
    let inventoryError: string | null = null;
    let quota: {
      dailyLimit: number;
      usageToday: number;
      dailyLeft: number;
      trialRemaining: number;
      totalLeftApprox: number;
    } | null = null;
    let account: {
      balanceUsdt: number;
      apiAccess?: string;
      hasApiSubscription: boolean;
    } | null = null;

    if (isConfigured && (checkInventory || includeDiagnostics)) {
      const [stockRes, quotaRes, meRes] = await Promise.all([
        checkInventory ? sparkClient.getStockSummary() : Promise.resolve(null),
        sparkClient.getQuota(),
        includeDiagnostics ? sparkClient.getMe() : Promise.resolve(null)
      ]);

      if (stockRes) {
        if (stockRes.success && stockRes.inventory) {
          inventory = stockRes.inventory;
        } else {
          inventoryError = stockRes.error || 'Failed to fetch Spark stock summary';
        }
      }

      if (quotaRes.success) {
        quota = {
          dailyLimit: quotaRes.dailyLimit ?? 0,
          usageToday: quotaRes.usageToday ?? 0,
          dailyLeft: quotaRes.dailyLeft ?? 0,
          trialRemaining: quotaRes.trialRemaining ?? 0,
          totalLeftApprox: quotaRes.totalLeftApprox ?? 0
        };
      }

      if (meRes && meRes.success) {
        account = {
          balanceUsdt: meRes.balanceUsdt ?? 0,
          apiAccess: meRes.apiAccess,
          hasApiSubscription: Boolean(meRes.hasApiSubscription)
        };
      }
    }

    return NextResponse.json({
      success: true,
      configured: isConfigured,
      autoFulfillEnabled: isAutoFulfillEnabled,
      inventory,
      inventoryError,
      quota,
      account
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { action } = body;

    if (action === 'TOGGLE_AUTO_FULFILL') {
      const enabled = Boolean(body.enabled);
      await db.setSetting(
        'kokos_pubg_auto_fulfill',
        enabled,
        'Automatic PUBG Mobile UID redemption via Spark API'
      );
      return NextResponse.json({
        success: true,
        autoFulfillEnabled: enabled,
        message: enabled
          ? 'PUBG UID Auto-Fulfillment via Spark API is now ON'
          : 'PUBG UID Auto-Fulfillment is now OFF (dispatches to Telegram Worker Bot)'
      });
    }

    if (action === 'TEST_LOOKUP') {
      const { playerId } = body;
      if (!playerId) {
        return NextResponse.json(
          { success: false, error: 'Player ID is required' },
          { status: 400 }
        );
      }
      const lookupRes = await sparkClient.lookupPlayer(String(playerId));
      return NextResponse.json({
        success: lookupRes.success,
        name: lookupRes.playerName,
        openid: lookupRes.openid,
        errorCode: lookupRes.errorCode,
        error: lookupRes.error
      });
    }

    if (action === 'TEST_INVENTORY') {
      const [invRes, quotaRes] = await Promise.all([
        sparkClient.getStockSummary(),
        sparkClient.getQuota()
      ]);
      return NextResponse.json({
        ...invRes,
        quota: quotaRes.success ? quotaRes : null
      });
    }

    return NextResponse.json(
      { success: false, error: 'Invalid action' },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
