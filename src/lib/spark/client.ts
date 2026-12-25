/**
 * Spark PUBG UC Auto Redeem REST API Client
 * Docs: https://api.pubgredeemerbot.com/docs
 * Endpoints:
 * - GET  /health
 * - GET  /v1/me
 * - GET  /v1/quota
 * - GET  /v1/stock/summary
 * - GET  /v1/player/lookup?player_id=...
 * - POST /v1/jobs/stock-redeem
 * - GET  /v1/jobs/{job_id}?wait=30
 * - GET  /v1/jobs?limit=10
 */

import { env } from '../config/env';

export const SPARK_DENOMINATIONS = [
  40500, 32400, 24300, 16200, 8100, 4500, 3850, 1800, 660, 325, 60
] as const;

export const MAX_SPARK_CODES_PER_JOB = 10;

const RETRY_HTTP_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const NON_RETRYABLE_API_ERRORS = new Set(['LOOKUP_FAILED', 'SERVICE_UNAVAILABLE']);

/**
 * Voucher-level error codes that indicate a bad stock code (which Spark removes from stock)
 * rather than a player/account failure — safe to auto-retry with fresh stock for only the failed count.
 */
export const SPARK_BAD_STOCK_ERROR_CODES = new Set([
  'REDEEM_CODE_ALREADY_USED',
  'CODE_EXPIRED',
  'CDKEY_STATUS_INVALID',
  'INVALID_CODE',
  'CODE_NOT_FOUND'
]);

/**
 * Midasbuy sometimes reports base UC (without bonus) as `denomination` on redeem rows
 * (e.g. 300 for a 325 UC pack, 600 for a 660 UC pack). Map known base values to full pack UC.
 */
const BASE_TO_FULL_PACK_UC: Record<number, number> = {
  60: 60,
  300: 325,
  600: 660,
  1500: 1800,
  3000: 3850,
  6000: 8100,
  12000: 16200,
  18000: 24300,
  24000: 32400,
  30000: 40500
};

export interface SparkPicksDecomposition {
  picks: Record<string, number>;
  vouchers: number[];
  totalCodes: number;
}

/**
 * Decompose a PUBG UC package amount into Spark stock-redeem `picks`.
 * Returns null if the amount cannot be represented using <= 10 supported vouchers.
 */
export function decomposeSparkPicks(totalUc: number): SparkPicksDecomposition | null {
  if (!Number.isInteger(totalUc) || totalUc <= 0) return null;

  if ((SPARK_DENOMINATIONS as readonly number[]).includes(totalUc)) {
    return {
      picks: { [String(totalUc)]: 1 },
      vouchers: [totalUc],
      totalCodes: 1
    };
  }

  let remaining = totalUc;
  const vouchers: number[] = [];
  const picks: Record<string, number> = {};

  for (const denom of SPARK_DENOMINATIONS) {
    while (remaining >= denom) {
      vouchers.push(denom);
      picks[String(denom)] = (picks[String(denom)] || 0) + 1;
      remaining -= denom;
      if (vouchers.length > MAX_SPARK_CODES_PER_JOB) return null;
    }
  }

  if (remaining !== 0 || vouchers.length === 0 || vouchers.length > MAX_SPARK_CODES_PER_JOB) {
    return null;
  }

  return {
    picks,
    vouchers,
    totalCodes: vouchers.length
  };
}

export interface SparkOrderDetails {
  cart_order_number?: string;
  order_number?: string;
  order_time_unix?: number;
  order_time_display?: string;
  payment?: string;
  status?: string;
  product?: string;
  rewards?: string;
  vip_points?: number;
  price?: string | number;
  player_id?: string;
  charac_name?: string;
  cdkey_name?: string;
  product_id?: string;
}

export interface SparkRedeemRow {
  code?: string;
  denomination?: number;
  success: boolean;
  msg?: string;
  err_code?: string;
  product_id?: string;
  cdkey_name?: string;
  charac_name?: string;
  order_number?: string;
  order_details?: SparkOrderDetails;
  spark_job_id?: string;
  result_index?: number;
}

export interface SparkJobDocument {
  id: string;
  type?: string;
  status: 'pending' | 'running' | 'done' | 'failed' | string;
  payload?: Record<string, any>;
  result?: any;
  error?: string | null;
  created_at_stamp?: number;
  started_at_stamp?: number;
  finished_at_stamp?: number | null;
}

export type SparkLookupErrorCode =
  | 'PLAYER_NOT_FOUND'
  | 'PLAYER_BANNED'
  | 'INVALID_PLAYER_ID'
  | 'LOOKUP_FAILED'
  | 'SERVICE_UNAVAILABLE'
  | 'QUOTA_EXHAUSTED'
  | 'NOT_CONFIGURED'
  | 'NETWORK_ERROR'
  | 'UNKNOWN';

export interface SparkLookupResult {
  success: boolean;
  playerName?: string;
  openid?: string;
  errorCode?: SparkLookupErrorCode;
  /** True when failure is upstream/network/quota — caller should not claim UID is wrong */
  isTransient?: boolean;
  error?: string;
}

export interface SparkAccountInfo {
  success: boolean;
  chatId?: number;
  balanceUsdt?: number;
  apiAccess?: string;
  hasApiSubscription?: boolean;
  error?: string;
}

export interface SparkQuotaInfo {
  success: boolean;
  trialRemaining?: number;
  dailyLimit?: number;
  usageToday?: number;
  dailyLeft?: number;
  totalLeftApprox?: number;
  error?: string;
}

export interface SparkStockSummary {
  success: boolean;
  inventory?: Record<string, number>;
  denominations?: number[];
  error?: string;
}

export interface SparkRedeemOutcome {
  status: 'FULL_SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILED';
  jobId?: string;
  jobIds?: string[];
  playerName?: string;
  redeemedUc: number;
  totalRequestedUc: number;
  succeededRows: SparkRedeemRow[];
  failedRows: SparkRedeemRow[];
  orderNumbers: string[];
  tookMs: number;
  error?: string;
}

/**
 * If EVERY failed row in a Spark stock-redeem outcome is a bad stock voucher defect
 * (e.g. REDEEM_CODE_ALREADY_USED, which Spark auto-removes from inventory), build a
 * replacement `picks` map for only those failed vouchers. Returns null if any failure
 * is player/account/unknown-related or lacks a valid Spark pack denomination.
 */
export function buildBadStockRetryPicks(
  failedRows: SparkRedeemRow[]
): { picks: Record<string, number>; totalCodes: number } | null {
  if (!Array.isArray(failedRows) || failedRows.length === 0) return null;

  const picks: Record<string, number> = {};
  let totalCodes = 0;

  for (const row of failedRows) {
    const code = String(row.err_code || '').trim().toUpperCase();
    if (!SPARK_BAD_STOCK_ERROR_CODES.has(code)) {
      return null;
    }

    const rawDenom = Number(row.denomination);
    if (!Number.isFinite(rawDenom) || rawDenom <= 0) {
      return null;
    }

    const fullPackDenom = (SPARK_DENOMINATIONS as readonly number[]).includes(rawDenom)
      ? rawDenom
      : BASE_TO_FULL_PACK_UC[rawDenom];

    if (!fullPackDenom || !(SPARK_DENOMINATIONS as readonly number[]).includes(fullPackDenom)) {
      return null;
    }

    const key = String(fullPackDenom);
    picks[key] = (picks[key] || 0) + 1;
    totalCodes++;
  }

  return totalCodes > 0 ? { picks, totalCodes } : null;
}

/**
 * Compute the full UC value credited by a single Spark redeem row (base + bonus rewards).
 */
export function extractRowTotalUc(row: SparkRedeemRow): number {
  const priceNum = Number(row.order_details?.price);
  if (Number.isFinite(priceNum) && priceNum > 0) {
    const rewardsStr = String(row.order_details?.rewards || '');
    const bonusMatch = rewardsStr.match(/(\d+)/);
    const bonusNum = bonusMatch ? parseInt(bonusMatch[1], 10) : 0;
    return priceNum + (Number.isFinite(bonusNum) ? bonusNum : 0);
  }

  const denom = Number(row.denomination);
  if (Number.isFinite(denom) && denom > 0) {
    return BASE_TO_FULL_PACK_UC[denom] ?? denom;
  }

  return 0;
}

/**
 * Normalize Spark job `result` (supports both `{ results: [...] }` batch and flat single-code shapes).
 */
export function extractRedeemRows(result: any): SparkRedeemRow[] {
  if (!result || typeof result !== 'object') return [];
  if (Array.isArray(result.results)) {
    return result.results.map((r: any) => ({
      ...r,
      success: Boolean(r?.success)
    }));
  }
  if ('success' in result || 'order_number' in result || 'err_code' in result) {
    return [
      {
        ...result,
        success: Boolean(result.success)
      }
    ];
  }
  return [];
}

function picksEqual(a: unknown, b: Record<string, number>): boolean {
  if (!a || typeof a !== 'object') return false;
  const objA = a as Record<string, unknown>;
  const keysA = Object.keys(objA).filter(k => Number(objA[k]) > 0).sort();
  const keysB = Object.keys(b).filter(k => Number(b[k]) > 0).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && Number(objA[k]) === Number(b[k]));
}

function isTransientGatewayError(status: number, parsedJson: any): boolean {
  if (!RETRY_HTTP_STATUSES.has(status)) return false;
  if (!parsedJson || typeof parsedJson !== 'object') return true;
  const detail = parsedJson.detail;
  const errCode = typeof detail === 'object' && detail ? detail.error : undefined;
  return !errCode || !NON_RETRYABLE_API_ERRORS.has(String(errCode));
}

function extractApiDetailError(parsedJson: any): { code?: string; message?: string } {
  if (!parsedJson || typeof parsedJson !== 'object') return {};
  const detail = parsedJson.detail;
  if (typeof detail === 'string') {
    return { message: detail };
  }
  if (detail && typeof detail === 'object') {
    return {
      code: detail.error ? String(detail.error) : undefined,
      message: detail.message ? String(detail.message) : detail.error ? String(detail.error) : undefined
    };
  }
  return {};
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class SparkClient {
  private get apiKey(): string {
    return env.spark.apiKey;
  }

  private get baseUrl(): string {
    return env.spark.apiUrl;
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  private authHeaders(includeJsonContentType = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-API-Key': this.apiKey
    };
    if (includeJsonContentType) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  /**
   * Account snapshot: USDT wallet balance, plan access level
   */
  async getMe(): Promise<SparkAccountInfo> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }
    try {
      const response = await fetch(`${this.baseUrl}/v1/me`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const detail = extractApiDetailError(data);
        return { success: false, error: detail.message || `Spark /v1/me failed (${response.status})` };
      }
      return {
        success: true,
        chatId: data.chat_id,
        balanceUsdt: Number(data.balance_usdt ?? 0),
        apiAccess: data.api_access,
        hasApiSubscription: Boolean(data.has_api_subscription)
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error calling Spark /v1/me' };
    }
  }

  /**
   * Daily request quota snapshot (0 quota cost)
   */
  async getQuota(): Promise<SparkQuotaInfo> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }
    try {
      const response = await fetch(`${this.baseUrl}/v1/quota`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const detail = extractApiDetailError(data);
        return { success: false, error: detail.message || `Spark /v1/quota failed (${response.status})` };
      }
      return {
        success: true,
        trialRemaining: Number(data.trial_remaining ?? 0),
        dailyLimit: Number(data.daily_limit_combined ?? 0),
        usageToday: Number(data.usage_today ?? 0),
        dailyLeft: Number(data.daily_left_subscription ?? 0),
        totalLeftApprox: Number(data.total_requests_left_approx ?? 0)
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error calling Spark /v1/quota' };
    }
  }

  /**
   * Live uploaded voucher stock counts grouped by UC denomination (0 quota cost)
   */
  async getStockSummary(): Promise<SparkStockSummary> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }
    try {
      const response = await fetch(`${this.baseUrl}/v1/stock/summary`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const detail = extractApiDetailError(data);
        return { success: false, error: detail.message || `Spark /v1/stock/summary failed (${response.status})` };
      }
      const rawMap = data.by_denomination_uc || {};
      const inventory: Record<string, number> = {};
      for (const [k, v] of Object.entries(rawMap)) {
        inventory[String(k)] = Number(v ?? 0);
      }
      const denominations = Array.isArray(data.denominations)
        ? data.denominations.map((d: any) => Number(d)).filter((n: number) => Number.isFinite(n))
        : Object.keys(inventory).map(Number).filter(Number.isFinite);
      return {
        success: true,
        inventory,
        denominations
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error calling Spark /v1/stock/summary' };
    }
  }

  /**
   * Resolve PUBG Mobile in-game player nickname before checkout (0.25 quota on HTTP 200 only)
   */
  async lookupPlayer(playerId: string): Promise<SparkLookupResult> {
    if (!this.isConfigured()) {
      return {
        success: false,
        errorCode: 'NOT_CONFIGURED',
        isTransient: true,
        error: 'SPARK_API_KEY is not configured'
      };
    }

    const cleanPlayerId = String(playerId || '').replace(/\D/g, '').trim();
    if (!cleanPlayerId || cleanPlayerId.length < 5 || cleanPlayerId.length > 24) {
      return {
        success: false,
        errorCode: 'INVALID_PLAYER_ID',
        isTransient: false,
        error: 'Invalid Player ID format (must be 5–24 digits)'
      };
    }

    try {
      const url = new URL(`${this.baseUrl}/v1/player/lookup`);
      url.searchParams.set('player_id', cleanPlayerId);

      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(30000)
      });

      const data = await response.json().catch(() => null);

      if (response.ok && data?.ok && data?.player_name) {
        return {
          success: true,
          playerName: String(data.player_name),
          openid: data.openid ? String(data.openid) : undefined
        };
      }

      const detail = extractApiDetailError(data);
      const rawCode = (detail.code || '').toUpperCase();

      if (response.status === 404 || rawCode === 'PLAYER_NOT_FOUND') {
        return {
          success: false,
          errorCode: 'PLAYER_NOT_FOUND',
          isTransient: false,
          error: detail.message || 'Player not found'
        };
      }

      if (response.status === 403 && rawCode === 'PLAYER_BANNED') {
        return {
          success: false,
          errorCode: 'PLAYER_BANNED',
          isTransient: false,
          error: detail.message || 'Player account is banned/restricted'
        };
      }

      if (response.status === 400 || rawCode === 'INVALID_PLAYER_ID') {
        return {
          success: false,
          errorCode: 'INVALID_PLAYER_ID',
          isTransient: false,
          error: detail.message || 'Invalid Player ID'
        };
      }

      if (response.status === 429) {
        return {
          success: false,
          errorCode: 'QUOTA_EXHAUSTED',
          isTransient: true,
          error: detail.message || 'Spark lookup quota or rate limit exceeded'
        };
      }

      if (response.status === 502 || rawCode === 'LOOKUP_FAILED') {
        return {
          success: false,
          errorCode: 'LOOKUP_FAILED',
          isTransient: true,
          error: detail.message || 'Upstream Midas lookup failed'
        };
      }

      if (response.status === 503 || rawCode === 'SERVICE_UNAVAILABLE') {
        return {
          success: false,
          errorCode: 'SERVICE_UNAVAILABLE',
          isTransient: true,
          error: detail.message || 'Spark lookup service temporarily unavailable'
        };
      }

      return {
        success: false,
        errorCode: 'UNKNOWN',
        isTransient: true,
        error: detail.message || `Player lookup failed (${response.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        errorCode: 'NETWORK_ERROR',
        isTransient: true,
        error: err?.message || 'Player lookup network error'
      };
    }
  }

  /**
   * Look for a matching stock_redeem job created in the last 120s to avoid double-submitting after a gateway drop
   */
  private async findRecentStockRedeemJob(
    playerId: string,
    picks: Record<string, number>
  ): Promise<string | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/jobs?limit=10`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      const jobs: SparkJobDocument[] = Array.isArray(data?.jobs) ? data.jobs : [];
      const nowSec = Math.floor(Date.now() / 1000);

      for (const job of jobs) {
        const createdStamp = Number(job.created_at_stamp || 0);
        if (nowSec - createdStamp > 120) continue;
        const p = job.payload || {};
        if (
          job.type === 'stock_redeem' &&
          String(p.player_id || '') === playerId &&
          picksEqual(p.picks, picks)
        ) {
          return job.id;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Queue a single or combo stock-redeem job (with dedupe-safe retry on transient gateway errors)
   */
  async createStockRedeemJob(
    playerId: string,
    picks: Record<string, number>
  ): Promise<{ success: boolean; jobId?: string; error?: string }> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }

    const cleanPlayerId = String(playerId || '').replace(/\D/g, '').trim();
    if (!cleanPlayerId) {
      return { success: false, error: 'Invalid player ID' };
    }

    const maxAttempts = 3;
    let lastError = 'Failed to create Spark stock-redeem job';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        await sleep(2000 * (attempt - 1));
        const existingJobId = await this.findRecentStockRedeemJob(cleanPlayerId, picks);
        if (existingJobId) {
          console.log(`[SparkClient] Dedupe recovered existing job ${existingJobId} for player ${cleanPlayerId}`);
          return { success: true, jobId: existingJobId };
        }
      }

      try {
        const response = await fetch(`${this.baseUrl}/v1/jobs/stock-redeem`, {
          method: 'POST',
          headers: this.authHeaders(true),
          body: JSON.stringify({ player_id: cleanPlayerId, picks }),
          signal: AbortSignal.timeout(30000)
        });

        const data = await response.json().catch(() => null);

        if (response.ok && data?.job_id) {
          return { success: true, jobId: String(data.job_id) };
        }

        if (isTransientGatewayError(response.status, data)) {
          lastError = `Transient gateway error (${response.status})`;
          continue;
        }

        const detail = extractApiDetailError(data);
        return {
          success: false,
          error: detail.message || `Spark stock-redeem rejected (${response.status})`
        };
      } catch (err: any) {
        lastError = err?.message || 'Network error creating Spark job';
        continue;
      }
    }

    return { success: false, error: lastError };
  }

  /**
   * Long-poll GET /v1/jobs/{jobId}?wait=30 until terminal state (done | failed) or maxWaitMs elapses
   */
  async waitForJob(
    jobId: string,
    maxWaitMs = 210 * 1000
  ): Promise<{ success: boolean; job?: SparkJobDocument; error?: string }> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }

    const startedAt = Date.now();
    let consecutiveErrors = 0;

    while (Date.now() - startedAt < maxWaitMs) {
      try {
        const remainingSec = Math.max(5, Math.min(30, Math.ceil((maxWaitMs - (Date.now() - startedAt)) / 1000)));
        const response = await fetch(`${this.baseUrl}/v1/jobs/${encodeURIComponent(jobId)}?wait=${remainingSec}`, {
          method: 'GET',
          headers: this.authHeaders(),
          signal: AbortSignal.timeout((remainingSec + 15) * 1000)
        });

        const data = await response.json().catch(() => null);

        if (response.ok && data) {
          consecutiveErrors = 0;
          const job = data as SparkJobDocument;
          if (job.status === 'done' || job.status === 'failed') {
            return { success: true, job };
          }
          // Still pending/running — continue long-polling
          continue;
        }

        if (isTransientGatewayError(response.status, data)) {
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            return { success: false, error: `Repeated gateway errors polling job ${jobId} (${response.status})` };
          }
          await sleep(2000);
          continue;
        }

        const detail = extractApiDetailError(data);
        return {
          success: false,
          error: detail.message || `Job polling failed (${response.status})`
        };
      } catch (err: any) {
        consecutiveErrors++;
        if (consecutiveErrors >= 5) {
          return { success: false, error: err?.message || `Network timeout polling job ${jobId}` };
        }
        await sleep(2000);
      }
    }

    return { success: false, error: `Timed out waiting for Spark job ${jobId} after ${Math.round(maxWaitMs / 1000)}s` };
  }

  /**
   * High-level helper: submit a stock-redeem job (single or combo), wait for completion,
   * and inspect every voucher row to return FULL_SUCCESS, PARTIAL_SUCCESS, or FAILED.
   */
  async redeemFromStock(
    playerId: string,
    picks: Record<string, number>,
    maxWaitMs = 240 * 1000
  ): Promise<SparkRedeemOutcome> {
    const startMs = Date.now();
    const totalRequestedUc = Object.entries(picks).reduce(
      (sum, [denom, qty]) => sum + Number(denom) * Number(qty),
      0
    );
    const expectedCodeCount = Object.values(picks).reduce((sum, qty) => sum + Number(qty), 0);

    const createRes = await this.createStockRedeemJob(playerId, picks);
    if (!createRes.success || !createRes.jobId) {
      return {
        status: 'FAILED',
        redeemedUc: 0,
        totalRequestedUc,
        succeededRows: [],
        failedRows: [],
        orderNumbers: [],
        tookMs: Date.now() - startMs,
        error: createRes.error || 'Failed to enqueue Spark job'
      };
    }

    const jobId = createRes.jobId;
    let waitRes = await this.waitForJob(jobId, maxWaitMs);

    // Final safety check: if long-polling timed out or hit transient errors, query the job directly once
    // so a job that actually finished on Spark's server is never misclassified as FAILED.
    if (!waitRes.success || !waitRes.job) {
      const finalCheck = await this.getJob(jobId);
      if (finalCheck.success && finalCheck.job && (finalCheck.job.status === 'done' || finalCheck.job.status === 'failed')) {
        console.log(`[SparkClient] Final getJob(${jobId}) recovered terminal status=${finalCheck.job.status} after waitForJob error: ${waitRes.error}`);
        waitRes = { success: true, job: finalCheck.job };
      }
    }

    if (!waitRes.success || !waitRes.job) {
      return {
        status: 'FAILED',
        jobId,
        jobIds: [jobId],
        redeemedUc: 0,
        totalRequestedUc,
        succeededRows: [],
        failedRows: [],
        orderNumbers: [],
        tookMs: Date.now() - startMs,
        error: waitRes.error || 'Failed waiting for Spark job'
      };
    }

    const job = waitRes.job;
    const tookMs = Date.now() - startMs;

    if (job.status === 'failed') {
      return {
        status: 'FAILED',
        jobId,
        jobIds: [jobId],
        redeemedUc: 0,
        totalRequestedUc,
        succeededRows: [],
        failedRows: [],
        orderNumbers: [],
        tookMs,
        error: job.error || 'Spark job failed'
      };
    }

    // 3-layer validation: job status === 'done', now inspect every voucher row
    const rows = extractRedeemRows(job.result).map((row, idx) => ({
      ...row,
      spark_job_id: jobId,
      result_index: idx
    }));
    const succeededRows = rows.filter(r => r.success);
    const failedRows = rows.filter(r => !r.success);

    const orderNumbers = succeededRows
      .map(r => r.order_number || r.order_details?.order_number || r.order_details?.cart_order_number)
      .filter((v): v is string => Boolean(v));

    const playerName =
      succeededRows.find(r => r.charac_name || r.order_details?.charac_name)?.charac_name ||
      succeededRows.find(r => r.order_details?.charac_name)?.order_details?.charac_name ||
      rows.find(r => r.charac_name)?.charac_name;

    const redeemedUc = succeededRows.reduce((sum, r) => sum + extractRowTotalUc(r), 0);

    if (succeededRows.length === expectedCodeCount && failedRows.length === 0) {
      return {
        status: 'FULL_SUCCESS',
        jobId,
        jobIds: [jobId],
        playerName,
        redeemedUc: redeemedUc || totalRequestedUc,
        totalRequestedUc,
        succeededRows,
        failedRows: [],
        orderNumbers,
        tookMs
      };
    }

    const failureSummary = failedRows
      .map(r => r.err_code || r.msg || 'REDEEM_FAILED')
      .join(', ');

    if (succeededRows.length > 0) {
      return {
        status: 'PARTIAL_SUCCESS',
        jobId,
        jobIds: [jobId],
        playerName,
        redeemedUc,
        totalRequestedUc,
        succeededRows,
        failedRows,
        orderNumbers,
        tookMs,
        error: failureSummary || 'Partial combo redemption failure'
      };
    }

    return {
      status: 'FAILED',
      jobId,
      jobIds: [jobId],
      playerName,
      redeemedUc: 0,
      totalRequestedUc,
      succeededRows: [],
      failedRows,
      orderNumbers: [],
      tookMs,
      error: failureSummary || 'All vouchers in Spark job failed'
    };
  }

  /**
   * Fetch a single Spark job document immediately (0 quota cost, used for receipt backfill)
   */
  async getJob(jobId: string): Promise<{ success: boolean; job?: SparkJobDocument; error?: string }> {
    if (!this.isConfigured()) {
      return { success: false, error: 'SPARK_API_KEY is not configured' };
    }
    const cleanId = String(jobId || '').trim();
    if (!cleanId) {
      return { success: false, error: 'jobId is required' };
    }

    try {
      const response = await fetch(`${this.baseUrl}/v1/jobs/${encodeURIComponent(cleanId)}`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const detail = extractApiDetailError(data);
        return { success: false, error: detail.message || `Spark /v1/jobs/${cleanId} failed (${response.status})` };
      }
      return { success: true, job: data as SparkJobDocument };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error fetching Spark job' };
    }
  }

  /**
   * Fetch Spark's rendered Midasbuy ORDER DETAILS screenshot (raw WebP bytes).
   * Endpoint: POST /api/v1/order/screenshot (0 daily quota; 15/min rate limit per API key)
   */
  async getOrderScreenshot(
    jobId: string,
    resultIndex = 0,
    webpQuality = 90
  ): Promise<{ success: boolean; webpBuffer?: Buffer; errorCode?: string; error?: string }> {
    if (!this.isConfigured()) {
      return { success: false, errorCode: 'NOT_CONFIGURED', error: 'SPARK_API_KEY is not configured' };
    }
    const cleanId = String(jobId || '').trim();
    if (!cleanId) {
      return { success: false, errorCode: 'INVALID_JOB_ID', error: 'jobId is required' };
    }

    try {
      const response = await fetch(`${this.baseUrl}/api/v1/order/screenshot`, {
        method: 'POST',
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
          Accept: 'image/webp'
        },
        body: JSON.stringify({
          job_id: cleanId,
          result_index: Math.max(0, Math.floor(resultIndex)),
          webp_quality: Math.min(100, Math.max(1, Math.floor(webpQuality)))
        }),
        signal: AbortSignal.timeout(20000)
      });

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (response.ok && contentType.includes('image/webp')) {
        const arrBuf = await response.arrayBuffer();
        if (arrBuf.byteLength > 0) {
          return { success: true, webpBuffer: Buffer.from(arrBuf) };
        }
        return { success: false, errorCode: 'EMPTY_IMAGE', error: 'Spark returned an empty screenshot buffer' };
      }

      const data = await response.json().catch(() => null);
      const detail = extractApiDetailError(data);
      return {
        success: false,
        errorCode: detail.code || `HTTP_${response.status}`,
        error: detail.message || `Spark screenshot failed (${response.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        errorCode: 'NETWORK_ERROR',
        error: err?.message || 'Network error fetching Spark screenshot'
      };
    }
  }
}

export const sparkClient = new SparkClient();
