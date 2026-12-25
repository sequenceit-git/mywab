import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { sparkInvoiceService } from '@/lib/services/spark-invoice';
import { getSparkInvoiceImageBuffer } from '@/lib/spark/invoice-renderer';

export const dynamic = 'force-dynamic';

/**
 * GET /api/orders/[id]/invoice?index=0
 * Renders and returns the Midasbuy ORDER DETAILS PNG invoice for a Spark-fulfilled order.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const requestedIndex = Math.max(0, parseInt(searchParams.get('index') || '0', 10) || 0);

    const order = await db.getOrderByCode(id);
    if (!order) {
      return NextResponse.json({ success: false, error: 'Order not found' }, { status: 404 });
    }

    const receipt = await sparkInvoiceService.resolveSparkReceiptForOrder(order);
    if (!receipt || receipt.rows.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No Spark invoice available for this order' },
        { status: 404 }
      );
    }

    const row = receipt.rows[requestedIndex] || receipt.rows[0];
    const rendered = await getSparkInvoiceImageBuffer(row.spark_job_id || receipt.job_id || undefined, row);

    return new NextResponse(new Uint8Array(rendered.buffer), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Disposition': `inline; filename="invoice-${order.order_id}-${requestedIndex + 1}.png"`,
        'Cache-Control': 'private, max-age=300',
        'X-Invoice-Source': rendered.source
      }
    });
  } catch (err: any) {
    console.error('[API Order Invoice Preview Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to render invoice' },
      { status: 500 }
    );
  }
}
