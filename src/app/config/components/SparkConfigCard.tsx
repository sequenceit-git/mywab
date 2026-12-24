'use client';

import React from 'react';
import { Search } from 'lucide-react';
import { PubgUidIcon } from '@/components/BrandIcons';

export interface SparkQuotaSummary {
  dailyLimit: number;
  usageToday: number;
  dailyLeft: number;
  trialRemaining: number;
  totalLeftApprox: number;
}

export interface SparkAccountSummary {
  balanceUsdt: number;
  apiAccess?: string;
  hasApiSubscription: boolean;
}

interface SparkConfigCardProps {
  sparkConfigured: boolean;
  sparkQuota: SparkQuotaSummary | null;
  sparkAccount: SparkAccountSummary | null;
  sparkLookupUid: string;
  setSparkLookupUid: (val: string) => void;
  sparkLookupLoading: boolean;
  sparkLookupResult: { name?: string; error?: string } | null;
  onLookupPlayer: (e: React.FormEvent) => void;
}

export const SparkConfigCard: React.FC<SparkConfigCardProps> = ({
  sparkConfigured,
  sparkQuota,
  sparkAccount,
  sparkLookupUid,
  setSparkLookupUid,
  sparkLookupLoading,
  sparkLookupResult,
  onLookupPlayer
}) => {
  return (
    <div className="p-5 sm:p-6 rounded-2xl bg-dark-900/90 border border-brand-500/30 space-y-4 shadow-lg relative overflow-hidden">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20 shrink-0">
            <PubgUidIcon className="w-5 h-5" />
          </div>
          <div>
            <h4 className="font-bold text-white text-sm flex items-center gap-1.5">
              <span>Spark PUBG UC API</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold">PUBG UID</span>
            </h4>
            <p className="text-[11px] text-slate-400">Single &amp; Combo UC Auto-Redemption (@SparkUCBot)</p>
          </div>
        </div>
        <span
          className={`text-[10px] font-bold px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0 ${
            sparkConfigured
              ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
              : 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
          }`}
        >
          {sparkConfigured ? 'API Key Configured' : 'Missing SPARK_API_KEY'}
        </span>
      </div>

      {/* Live Quota & Account Summary */}
      {sparkConfigured && (sparkQuota || sparkAccount) && (
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Daily Quota Left</span>
            <span className={`text-xs font-mono font-bold ${(sparkQuota?.totalLeftApprox ?? 0) > 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
              {sparkQuota ? `${sparkQuota.totalLeftApprox} / ${sparkQuota.dailyLimit}` : '—'}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">API Access</span>
            <span className={`text-xs font-mono font-bold ${sparkAccount?.apiAccess === 'full' ? 'text-emerald-400' : 'text-amber-300'}`}>
              {sparkAccount?.apiAccess || '—'}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">USDT Wallet</span>
            <span className="text-xs font-mono font-bold text-slate-200">
              {sparkAccount ? `$${sparkAccount.balanceUsdt.toFixed(2)}` : '—'}
            </span>
          </div>
        </div>
      )}

      {/* Auto-Fulfillment & stock check note */}
      <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/60 text-[11px] text-slate-400">
        Per-package auto-fulfillment toggle and live UC voucher stock check live on <b className="text-slate-200">Pricing → PUBG UID package list</b>.
      </div>

      {/* Test Player Character Lookup (0.25 quota on success) */}
      <form onSubmit={onLookupPlayer} className="flex gap-2">
        <div className="relative flex-1">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Test Player UID (e.g. 51613056155)"
            value={sparkLookupUid}
            onChange={(e) => setSparkLookupUid(e.target.value)}
            className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-brand-500"
          />
        </div>
        <button
          type="submit"
          disabled={sparkLookupLoading || !sparkConfigured}
          className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold disabled:opacity-50"
        >
          {sparkLookupLoading ? 'Checking...' : 'Verify'}
        </button>
      </form>

      {sparkLookupResult && (
        <div
          className={`p-2 rounded-xl text-xs flex items-center gap-2 ${
            sparkLookupResult.name
              ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-300'
              : 'bg-rose-500/10 border border-rose-500/20 text-rose-300'
          }`}
        >
          {sparkLookupResult.name ? (
            <span>
              ✅ Player In-Game Name: <b className="font-bold text-white">{sparkLookupResult.name}</b>
            </span>
          ) : (
            <span>❌ {sparkLookupResult.error}</span>
          )}
        </div>
      )}
    </div>
  );
};
