import React from 'react';
import { ImageResponse } from 'next/og';
import type { SparkReceiptRowData } from '@/types';
import { sparkClient } from './client';

/**
 * Format timestamp in Midasbuy style: "DD/MM/YYYY, HH:MM:SS"
 */
export function formatMidasOrderTime(row: SparkReceiptRowData): string {
  if (row.order_time_unix && Number.isFinite(row.order_time_unix)) {
    const d = new Date(row.order_time_unix * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    // Display in Asia/Dhaka (UTC+6) to match Bangladesh store local time
    const bd = new Date(d.getTime() + 6 * 60 * 60 * 1000);
    return `${pad(bd.getUTCDate())}/${pad(bd.getUTCMonth() + 1)}/${bd.getUTCFullYear()}, ${pad(bd.getUTCHours())}:${pad(bd.getUTCMinutes())}:${pad(bd.getUTCSeconds())}`;
  }
  if (row.order_time_display) {
    return row.order_time_display.replace(/\s*\(UTC\+0\)\s*$/i, '').trim();
  }
  const now = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(now.getUTCDate())}/${pad(now.getUTCMonth() + 1)}/${now.getUTCFullYear()}, ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
}

/**
 * Split long Midasbuy order numbers cleanly across 2 lines (matching Midasbuy UI wrapping).
 * e.g. "-CART1001-20261122-Ctu39Ocjw50X" -> ["-CART1001-20261122-", "Ctu39Ocjw50X"]
 */
function splitOrderNumber(orderNumber: string): [string, string | null] {
  const clean = (orderNumber || 'N/A').trim();
  if (clean.length <= 22) return [clean, null];
  const lastDash = clean.lastIndexOf('-');
  if (lastDash > 8 && lastDash < clean.length - 3) {
    return [clean.slice(0, lastDash + 1), clean.slice(lastDash + 1)];
  }
  return [clean.slice(0, 20), clean.slice(20)];
}

/**
 * Parse Rewards field like "UC* 60" into white prefix + warm orange accent to match Midasbuy styling.
 */
function parseRewardsDisplay(rewards: string): { hasBonus: boolean; prefix: string; accent: string } {
  const clean = (rewards || '').trim();
  if (!clean || /^no\s*rewards$/i.test(clean)) {
    return { hasBonus: false, prefix: 'No Rewards', accent: '' };
  }
  const match = clean.match(/^([A-Za-z]+)\s*(\*\s*\d+.*)$/);
  if (match) {
    return { hasBonus: true, prefix: match[1], accent: match[2] };
  }
  return { hasBonus: true, prefix: clean, accent: '' };
}

/**
 * Render the exact Midasbuy-style dark-navy "ORDER DETAILS" invoice card locally as a PNG buffer.
 * Used as an automatic zero-rate-limit fallback whenever Spark's screenshot API is unavailable.
 */
export async function renderOrderDetailsPng(row: SparkReceiptRowData): Promise<Buffer> {
  const [ordLine1, ordLine2] = splitOrderNumber(row.order_number);
  const timeText = formatMidasOrderTime(row);
  const paymentText = row.payment || 'redeem';
  const statusText = row.status || 'Success';
  const productText = row.product || 'UC';
  const rewardsParsed = parseRewardsDisplay(row.rewards || 'No Rewards');
  const vipPoints = Number.isFinite(Number(row.vip_points)) ? Number(row.vip_points) : 0;
  const accountLine = row.charac_name
    ? `${row.player_id} (${row.charac_name})`
    : row.player_id || 'N/A';
  const priceText = String(row.price || '0');

  const labelStyle: React.CSSProperties = {
    width: '215px',
    color: '#9AA3BD',
    fontSize: '24px',
    fontWeight: 400,
    display: 'flex',
    flexShrink: 0
  };

  const valueStyle: React.CSSProperties = {
    color: '#F1F5F9',
    fontSize: '24px',
    fontWeight: 500,
    display: 'flex',
    flexDirection: 'column',
    flex: 1
  };

  const imgResponse = new ImageResponse(
    (
      <div
        style={{
          width: '640px',
          height: '960px',
          background: 'linear-gradient(180deg, #161A2E 0%, #121627 100%)',
          display: 'flex',
          flexDirection: 'column',
          padding: '44px 40px 42px 40px',
          fontFamily: 'sans-serif',
          color: '#F1F5F9',
          justifyContent: 'space-between'
        }}
      >
        {/* Main Content */}
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {/* Header Row */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'row',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '64px'
            }}
          >
            <div
              style={{
                fontSize: '30px',
                fontWeight: 800,
                letterSpacing: '0.5px',
                color: '#FFFFFF',
                display: 'flex'
              }}
            >
              ORDER DETAILS
            </div>
            <svg
              width="28"
              height="28"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#CBD5E1"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </div>

          {/* Section 1: Order Meta */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '30px' }}>
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start' }}>
              <div style={labelStyle}>Order Number :</div>
              <div style={{ ...valueStyle, gap: '6px' }}>
                <div style={{ display: 'flex' }}>{ordLine1}</div>
                {ordLine2 ? <div style={{ display: 'flex' }}>{ordLine2}</div> : null}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>Time :</div>
              <div style={valueStyle}>{timeText}</div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>Payment :</div>
              <div style={valueStyle}>{paymentText}</div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>Status :</div>
              <div style={valueStyle}>{statusText}</div>
            </div>
          </div>

          {/* Divider 1 */}
          <div
            style={{
              height: '1px',
              width: '100%',
              backgroundColor: '#252B45',
              marginTop: '38px',
              marginBottom: '38px',
              display: 'flex'
            }}
          />

          {/* Section 2: Product & Account */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '30px' }}>
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>Product :</div>
              <div style={valueStyle}>{productText}</div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>Rewards :</div>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', fontSize: '24px', fontWeight: 500 }}>
                <span style={{ color: rewardsParsed.hasBonus ? '#F1F5F9' : '#9AA3BD' }}>
                  {rewardsParsed.prefix}
                </span>
                {rewardsParsed.accent ? (
                  <span style={{ color: '#E86C3A', marginLeft: '2px', fontWeight: 600 }}>
                    {rewardsParsed.accent}
                  </span>
                ) : null}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
              <div style={labelStyle}>VIP Points :</div>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '10px' }}>
                <div
                  style={{
                    width: '24px',
                    height: '24px',
                    borderRadius: '12px',
                    background: 'linear-gradient(135deg, #CBD5E1 0%, #64748B 100%)',
                    border: '2px solid #E2E8F0',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '12px',
                    fontWeight: 800,
                    color: '#1E293B'
                  }}
                >
                  V
                </div>
                <div style={{ fontSize: '24px', fontWeight: 500, color: '#F1F5F9', display: 'flex' }}>
                  {`x${vipPoints}`}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start' }}>
              <div style={labelStyle}>Account:</div>
              <div style={{ ...valueStyle, gap: '8px' }}>
                <div style={{ display: 'flex' }}>{accountLine}</div>
                <div style={{ display: 'flex', color: '#E2E8F0' }}>PUBG MOBILE</div>
              </div>
            </div>
          </div>

          {/* Divider 2 */}
          <div
            style={{
              height: '1px',
              width: '100%',
              backgroundColor: '#252B45',
              marginTop: '38px',
              marginBottom: '38px',
              display: 'flex'
            }}
          />

          {/* Section 3: Price */}
          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
            <div style={labelStyle}>Price :</div>
            <div style={{ fontSize: '30px', fontWeight: 800, color: '#FFFFFF', display: 'flex' }}>
              {priceText}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            paddingTop: '24px'
          }}
        >
          <div style={{ fontSize: '23px', fontWeight: 500, color: '#4285F4', display: 'flex' }}>
            Feedback Problem
          </div>
        </div>
      </div>
    ),
    {
      width: 640,
      height: 960
    }
  );

  const arrayBuffer = await imgResponse.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Convert raw WebP bytes from Spark's screenshot endpoint into WhatsApp-compatible PNG via sharp.
 */
async function convertWebpToPng(webpBuffer: Buffer): Promise<Buffer> {
  const sharpMod = await import('sharp');
  const sharpFn = (sharpMod as any).default || sharpMod;
  return await sharpFn(webpBuffer).png().toBuffer();
}

/**
 * Hybrid Invoice Image Generator:
 * 1) Primary: fetch Spark's official Midasbuy screenshot (POST /api/v1/order/screenshot) and convert WebP -> PNG.
 * 2) Automatic fallback: render the exact dark-navy ORDER DETAILS card locally via next/og if Spark is rate-limited/unavailable.
 */
export async function getSparkInvoiceImageBuffer(
  jobId: string | undefined,
  row: SparkReceiptRowData
): Promise<{ buffer: Buffer; mimeType: 'image/png'; source: 'spark_api' | 'local_fallback' }> {
  if (jobId && sparkClient.isConfigured()) {
    try {
      const shotRes = await sparkClient.getOrderScreenshot(jobId, row.result_index, 92);
      if (shotRes.success && shotRes.webpBuffer) {
        const pngBuffer = await convertWebpToPng(shotRes.webpBuffer);
        if (pngBuffer.length > 0) {
          return { buffer: pngBuffer, mimeType: 'image/png', source: 'spark_api' };
        }
      } else {
        console.warn(`[SparkInvoiceRenderer] Spark screenshot API skipped (${shotRes.errorCode}: ${shotRes.error}); falling back to local PNG renderer.`);
      }
    } catch (err: any) {
      console.warn(`[SparkInvoiceRenderer] Spark screenshot/WebP conversion failed (${err?.message || err}); falling back to local PNG renderer.`);
    }
  }

  const localPng = await renderOrderDetailsPng(row);
  return { buffer: localPng, mimeType: 'image/png', source: 'local_fallback' };
}
