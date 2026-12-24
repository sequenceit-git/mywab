'use client';

import React, { useState, useEffect } from 'react';
import { Header } from '@/components/Header';
import {
  Search,
  CheckCircle2,
  Clock,
  Send,
  Phone,
  RefreshCw,
  XCircle,
  ChevronLeft,
  ChevronRight,
  ShieldAlert,
  Ban,
  X,
  CreditCard,
  FileImage
} from 'lucide-react';
import { Order, OrderStatus } from '@/types';
import { getAccountFieldInfo } from '@/lib/chat/input-parser';

// A paid PENDING_CLAIM order with no Telegram card yet is waiting in the dispatch queue.
const getDisplayStatus = (o: Order): string =>
  o.status === 'PENDING_CLAIM' && !o.telegram_message_id ? 'QUEUE' : o.status;

const statusBadgeClass = (displayStatus: string): string =>
  displayStatus === 'QUEUE'
    ? 'bg-sky-500/20 text-sky-400 border border-sky-500/30'
    : displayStatus === 'PENDING_CLAIM'
    ? 'status-badge-pending'
    : displayStatus === 'DELIVERED'
    ? 'status-badge-delivered'
    : displayStatus === 'CANCELLED'
    ? 'bg-rose-500/20 text-rose-400 border border-rose-500/30'
    : 'status-badge-claimed';
import { WhatsAppIcon, TelegramIcon, BkashIcon, NagadIcon, RocketIcon } from '@/components/BrandIcons';

const ITEMS_PER_PAGE = 10;

export default function OrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [showMobileDetail, setShowMobileDetail] = useState(false);

  // Pagination State
  const [currentPage, setCurrentPage] = useState(1);

  // Cancel Order Modal State
  const [cancellingOrder, setCancellingOrder] = useState<Order | null>(null);
  const [cancellationReason, setCancellationReason] = useState('');
  const [isCancelling, setIsCancelling] = useState(false);
  const [redispatchingId, setRedispatchingId] = useState<string | null>(null);
  const [redispatchSuccess, setRedispatchSuccess] = useState<string | null>(null);

  // Spark Invoice Resend & Preview State
  const [resendingInvoiceId, setResendingInvoiceId] = useState<string | null>(null);
  const [invoiceFeedback, setInvoiceFeedback] = useState<{
    orderId: string;
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [previewInvoice, setPreviewInvoice] = useState<{ order: Order; index: number } | null>(null);

  const hasSparkInvoice = (order: Order | null | undefined): boolean => {
    if (!order) return false;
    if (order.spark_receipt && Array.isArray(order.spark_receipt.rows) && order.spark_receipt.rows.length > 0) {
      return true;
    }
    const notes = order.customer_notes || '';
    return /Spark Job:\s*(?!N\/A\b)[a-zA-Z0-9_-]+/i.test(notes);
  };

  // Ref to track user's active selected order ID across periodic polling intervals
  const selectedOrderIdRef = React.useRef<string | null>(null);

  const handleSelectOrder = (order: Order) => {
    selectedOrderIdRef.current = order.order_id || order.id;
    setSelectedOrder(order);
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setShowMobileDetail(true);
    }
  };

  const fetchOrders = async () => {
    try {
      const res = await fetch('/api/orders', {
        headers: { 'ngrok-skip-browser-warning': 'true' }
      });
      if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
        const data = await res.json();
        if (data.success && Array.isArray(data.orders)) {
          setOrders(data.orders);
          setSelectedOrder(prev => {
            const currentSelectedId = selectedOrderIdRef.current || prev?.order_id || prev?.id;
            if (!currentSelectedId) {
              const firstOrder = data.orders[0] || null;
              if (firstOrder) {
                selectedOrderIdRef.current = firstOrder.order_id || firstOrder.id;
              }
              return firstOrder;
            }
            // Keep the user's chosen order selected and update with any fresh data from server
            const updated = data.orders.find((o: Order) => 
              (o.order_id && o.order_id === currentSelectedId) || 
              (o.id && o.id === currentSelectedId)
            );
            return updated || prev || data.orders[0] || null;
          });
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchOrders();
    const interval = setInterval(fetchOrders, 4000);
    return () => clearInterval(interval);
  }, []);

  // Reset to page 1 when search or filter changes
  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, filterStatus]);

  const handleUpdateStatus = async (orderIdCode: string, newStatus: OrderStatus, reason?: string) => {
    try {
      const res = await fetch(`/api/orders/${orderIdCode}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true'
        },
        body: JSON.stringify({ status: newStatus, reason }),
      });
      if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
        const data = await res.json();
        if (data.success) {
          fetchOrders();
          setSelectedOrder(prev => (prev && (prev.order_id === orderIdCode || prev.id === orderIdCode) ? { ...prev, status: newStatus } : prev));
        }
      }
    } catch (e) {
      console.error('Failed to update status:', e);
    }
  };

  const handleConfirmCancelOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancellingOrder) return;
    setIsCancelling(true);

    try {
      await handleUpdateStatus(cancellingOrder.order_id, 'CANCELLED', cancellationReason.trim() || 'অ্যাডমিন কর্তৃক বাতিল করা হয়েছে (Cancelled by Admin)');
      setCancellingOrder(null);
      setCancellationReason('');
    } catch (err) {
      console.error('Error cancelling order:', err);
    } finally {
      setIsCancelling(false);
    }
  };

  const handleRedispatchTelegram = async (orderIdCode: string) => {
    setRedispatchingId(orderIdCode);
    setRedispatchSuccess(null);
    try {
      const res = await fetch(`/api/orders/${orderIdCode}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true'
        },
        body: JSON.stringify({ action: 'redispatch' })
      });
      const data = await res.json();
      if (data.success) {
        setRedispatchSuccess(orderIdCode);
        setTimeout(() => setRedispatchSuccess(null), 3000);
      } else {
        alert(data.error || data.message || 'Failed to dispatch to Telegram');
      }
    } catch (e) {
      console.error('Failed to redispatch:', e);
      alert('Network error while dispatching to Telegram');
    } finally {
      setRedispatchingId(null);
    }
  };

  const handleResendSparkInvoice = async (orderIdCode: string) => {
    setResendingInvoiceId(orderIdCode);
    setInvoiceFeedback(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderIdCode)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true'
        },
        body: JSON.stringify({ action: 'resend_spark_invoice' })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setInvoiceFeedback({
          orderId: orderIdCode,
          type: 'success',
          text: data.message || 'Invoice resent to customer on WhatsApp!'
        });
        if (data.order) {
          setSelectedOrder((prev) =>
            prev && (prev.order_id === orderIdCode || prev.id === data.order.id) ? data.order : prev
          );
        }
        fetchOrders();
      } else {
        setInvoiceFeedback({
          orderId: orderIdCode,
          type: 'error',
          text: data.message || data.error || 'Failed to resend invoice'
        });
      }
    } catch {
      setInvoiceFeedback({
        orderId: orderIdCode,
        type: 'error',
        text: 'Network error while resending invoice'
      });
    } finally {
      setResendingInvoiceId(null);
    }
  };

  const activeOrders = orders.filter(o => o.status !== 'PENDING_PAYMENT');

  const filteredOrders = activeOrders.filter(o => {
    const matchesFilter = filterStatus === 'ALL' || getDisplayStatus(o) === filterStatus;
    const matchesSearch =
      o.order_id.toLowerCase().includes(searchQuery.toLowerCase()) ||
      o.delivery_phone.includes(searchQuery) ||
      (o.player_uid && o.player_uid.includes(searchQuery)) ||
      (o.trx_id && o.trx_id.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.invoice_id && o.invoice_id.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.customer?.name && o.customer.name.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (o.delivery_address?.address && o.delivery_address.address.toLowerCase().includes(searchQuery.toLowerCase()));
    return matchesFilter && matchesSearch;
  });

  // Pagination Calculations
  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / ITEMS_PER_PAGE));
  const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
  const endIndex = startIndex + ITEMS_PER_PAGE;
  const paginatedOrders = filteredOrders.slice(startIndex, endIndex);

  const getPaymentIcon = (method?: string) => {
    const m = (method || '').toLowerCase();
    if (m.includes('zinipay')) return <CreditCard className="w-3.5 h-3.5 text-cyan-400" />;
    if (m.includes('bkash')) return <BkashIcon className="w-3.5 h-3.5" />;
    if (m.includes('nagad')) return <NagadIcon className="w-3.5 h-3.5" />;
    if (m.includes('rocket')) return <RocketIcon className="w-3.5 h-3.5" />;
    if (m.includes('card')) return <CreditCard className="w-3.5 h-3.5 text-cyan-400" />;
    return <CreditCard className="w-3.5 h-3.5 text-cyan-400" />;
  };

  const renderDetailPanel = (isModal = false) => {
    if (!selectedOrder) {
      return (
        <div className="p-8 rounded-2xl bg-dark-900/50 border border-slate-800/60 text-center text-xs text-slate-500">
          Select an order from the list to view full details and actions.
        </div>
      );
    }

    const selProd = selectedOrder.items?.[0]?.product_name || '';
    const selUid = selectedOrder.player_uid || selectedOrder.delivery_address?.name || 'N/A';
    const selAccInfo = getAccountFieldInfo(selUid, selProd);
    const cleanPhone = (selectedOrder.delivery_phone || '').replace(/\D/g, '');

    return (
      <div className={`p-4 sm:p-5 rounded-2xl bg-dark-900/95 border border-slate-800/80 space-y-4 shadow-2xl ${isModal ? 'max-h-[85vh] overflow-y-auto' : 'sticky top-24'}`}>
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-400">Top-Up Order</span>
            <h3 className="text-sm font-bold text-white font-mono">{selectedOrder.order_id}</h3>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`text-[10px] font-bold px-2.5 py-1 rounded-full ${statusBadgeClass(getDisplayStatus(selectedOrder))}`}
            >
              {getDisplayStatus(selectedOrder)}
            </span>
            {isModal && (
              <button
                onClick={() => setShowMobileDetail(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white bg-slate-800/80"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Dynamic Account / UID & Top-up details */}
        <div className="p-3 rounded-xl bg-slate-950/80 border border-brand-500/30 space-y-1.5 text-xs">
          <div className="text-[10px] uppercase font-bold text-brand-400">{selAccInfo.emoji} {selAccInfo.labelEn}</div>
          <div className="text-base font-mono font-black text-white tracking-wider break-all">
            {selUid}
          </div>
          <div className="text-[11px] text-slate-400 flex items-center gap-2 flex-wrap pt-0.5">
            <div className="flex items-center gap-1.5 shrink-0">
              {getPaymentIcon(selectedOrder.payment_method)}
              <span className="font-semibold text-slate-200">{selectedOrder.payment_method || 'bKash/Nagad/Rocket'}</span>
            </div>
            <span className="text-slate-600">|</span>
            <div>
              <span>TrxID: </span>
              <b className="font-mono text-emerald-400 font-semibold">{selectedOrder.trx_id || 'N/A'}</b>
            </div>
            {selectedOrder.invoice_id && (
              <>
                <span className="text-slate-600">|</span>
                <div className="flex items-center gap-1">
                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">ZiniPay Auto</span>
                  <span className="font-mono text-slate-400 text-[10px]">#{selectedOrder.invoice_id}</span>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Items */}
        <div className="space-y-2">
          <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider">Top-Up / Subscription Packages</h4>
          <div className="space-y-1.5">
            {selectedOrder.items?.map((item, i) => (
              <div key={i} className="flex items-center justify-between text-xs p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/50">
                <div className="pr-2">
                  <div className="text-slate-200 font-semibold">{item.product_name}</div>
                  <div className="text-[10px] text-slate-400">Qty: {item.quantity} × ৳{item.unit_price}</div>
                </div>
                <div className="font-bold text-brand-400 whitespace-nowrap">৳{item.subtotal}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Customer Info */}
        <div className="space-y-2 pt-2 border-t border-slate-800 text-xs">
          <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider">Customer Details</h4>
          <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/50 space-y-2 text-slate-300">
            <div className="flex items-center justify-between">
              <div><b>Phone:</b> {selectedOrder.delivery_phone}</div>
              <a
                href={`https://wa.me/${cleanPhone}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-500/15 text-emerald-400 text-[10px] font-semibold hover:bg-emerald-500/25 border border-emerald-500/30"
              >
                <WhatsAppIcon className="w-3 h-3" />
                Chat
              </a>
            </div>
            {selectedOrder.customer_notes && (
              <div className="text-amber-400 text-[11px] pt-1 border-t border-slate-800/40"><b>Notes:</b> {selectedOrder.customer_notes}</div>
            )}
          </div>
        </div>

        {/* Worker Assignment */}
        <div className="space-y-2 pt-2 border-t border-slate-800 text-xs">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider">Telegram Dispatch</h4>
            {selectedOrder.invoice_id && (
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                🟢 Auto-Paid (ZiniPay)
              </span>
            )}
          </div>
          <div className="p-3 rounded-xl bg-telegram-500/10 border border-telegram-500/20 text-xs space-y-2">
            <div className="text-telegram-500 font-semibold flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                <TelegramIcon className="w-3.5 h-3.5 shrink-0" />
                <span>{selectedOrder.current_worker ? `Claimed by: ${selectedOrder.current_worker.full_name}` : 'Dispatched to Worker Group (Pending Claim)'}</span>
              </div>
            </div>
            {selectedOrder.current_worker?.telegram_username && (
              <div className="text-[11px] text-slate-400 font-mono">@{selectedOrder.current_worker.telegram_username}</div>
            )}
            {selectedOrder.status !== 'DELIVERED' && selectedOrder.status !== 'CANCELLED' && (
              <div className="pt-2 border-t border-telegram-500/20 flex items-center justify-between gap-2">
                <span className="text-[10px] text-slate-400">
                  {redispatchSuccess === selectedOrder.order_id ? '✅ Re-sent to Telegram!' : 'Worker group card:'}
                </span>
                <button
                  type="button"
                  onClick={() => handleRedispatchTelegram(selectedOrder.order_id)}
                  disabled={redispatchingId === selectedOrder.order_id}
                  className="px-2.5 py-1 rounded-lg bg-telegram-500/20 hover:bg-telegram-500/30 text-telegram-400 text-[10px] font-bold flex items-center gap-1 transition disabled:opacity-50"
                >
                  <Send className="w-3 h-3" />
                  <span>{redispatchingId === selectedOrder.order_id ? 'Sending...' : 'Re-dispatch Card'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Stage-based Action Controls */}
        <div className="pt-2 border-t border-slate-800 space-y-2">
          <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider">Admin Actions</h4>

          {/* 1. DELIVERED: Order complete + Spark Invoice Resend/Preview if Spark-fulfilled */}
          {selectedOrder.status === 'DELIVERED' && (
            <div className="space-y-2.5">
              <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-center space-y-1">
                <div className="font-bold text-emerald-400 flex items-center justify-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Order Delivered &amp; Completed</span>
                </div>
                <div className="text-[11px] text-slate-400">
                  This order has been fulfilled. No further actions required.
                </div>
              </div>

              {hasSparkInvoice(selectedOrder) && (
                <div className="p-3 rounded-xl bg-slate-950/70 border border-indigo-500/25 space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-bold text-indigo-300 flex items-center gap-1.5">
                      <FileImage className="w-3.5 h-3.5" />
                      <span>Midasbuy Invoice ({selectedOrder.spark_receipt?.rows?.length || 1} card{(selectedOrder.spark_receipt?.rows?.length || 1) > 1 ? 's' : ''})</span>
                    </span>
                    {selectedOrder.spark_receipt?.invoice_sent_at && (
                      <span className="text-[10px] text-slate-400">
                        {selectedOrder.spark_receipt.resend_count
                          ? `Resent ${selectedOrder.spark_receipt.resend_count}x`
                          : 'Auto-sent'}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setPreviewInvoice({ order: selectedOrder, index: 0 })}
                      className="py-2 px-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition"
                    >
                      <FileImage className="w-3.5 h-3.5 text-indigo-400" />
                      <span>Preview</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResendSparkInvoice(selectedOrder.order_id)}
                      disabled={resendingInvoiceId === selectedOrder.order_id}
                      className="py-2 px-2.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center justify-center gap-1.5 transition disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{resendingInvoiceId === selectedOrder.order_id ? 'Sending...' : 'Resend Invoice'}</span>
                    </button>
                  </div>

                  {invoiceFeedback && invoiceFeedback.orderId === selectedOrder.order_id && (
                    <div
                      className={`p-2 rounded-lg text-[11px] font-medium text-center ${
                        invoiceFeedback.type === 'success'
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                      }`}
                    >
                      {invoiceFeedback.type === 'success' ? '✅ ' : '❌ '}
                      {invoiceFeedback.text}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 2. CANCELLED: Option to reopen */}
          {selectedOrder.status === 'CANCELLED' && (
            <div className="p-3.5 rounded-xl bg-rose-950/30 border border-rose-500/30 text-xs text-rose-300 space-y-2 text-center">
              <div className="font-bold flex items-center justify-center gap-1.5">
                <Ban className="w-3.5 h-3.5 text-rose-400" />
                <span>Order Cancelled</span>
              </div>
              <div className="text-[11px] text-slate-400">
                This order is cancelled and worker assignment is released.
              </div>
              <button
                onClick={() => {
                  handleUpdateStatus(selectedOrder.order_id, 'PENDING_CLAIM');
                  if (isModal) setShowMobileDetail(false);
                }}
                className="mt-1 py-1.5 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 transition inline-flex items-center gap-1"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Reopen (to Pending Claim)</span>
              </button>
            </div>
          )}

          {/* 3. PROCESSING: Currently working on it — can Mark Delivered or Cancel */}
          {selectedOrder.status === 'PROCESSING' && (
            <div className="space-y-2">
              <button
                onClick={() => {
                  handleUpdateStatus(selectedOrder.order_id, 'DELIVERED');
                  if (isModal) setShowMobileDetail(false);
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-brand-500 hover:bg-brand-400 text-xs font-bold text-dark-950 transition shadow-sm flex items-center justify-center gap-1.5"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Mark Delivered</span>
              </button>
              <button
                onClick={() => {
                  setCancellingOrder(selectedOrder);
                  setCancellationReason('');
                  if (isModal) setShowMobileDetail(false);
                }}
                className="w-full py-2 px-3 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-400 hover:text-rose-300 text-xs font-bold flex items-center justify-center gap-1.5 transition"
              >
                <Ban className="w-3.5 h-3.5" />
                <span>Cancel Order</span>
              </button>
            </div>
          )}

          {/* 4. CLAIMED: Claimed by worker/admin — move to processing, deliver, release, or cancel */}
          {selectedOrder.status === 'CLAIMED' && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    handleUpdateStatus(selectedOrder.order_id, 'PROCESSING');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2.5 px-3 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/30 text-sky-300 text-xs font-semibold transition text-center flex items-center justify-center gap-1.5"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>Start Processing</span>
                </button>
                <button
                  onClick={() => {
                    handleUpdateStatus(selectedOrder.order_id, 'DELIVERED');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2.5 px-3 rounded-xl bg-brand-500 hover:bg-brand-400 text-xs font-bold text-dark-950 transition shadow-sm text-center flex items-center justify-center gap-1.5"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Mark Delivered</span>
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    handleUpdateStatus(selectedOrder.order_id, 'PENDING_CLAIM');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 transition text-center"
                >
                  Release Claim
                </button>
                <button
                  onClick={() => {
                    setCancellingOrder(selectedOrder);
                    setCancellationReason('');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2 px-3 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-400 hover:text-rose-300 text-xs font-bold flex items-center justify-center gap-1.5 transition"
                >
                  <Ban className="w-3.5 h-3.5" />
                  <span>Cancel Order</span>
                </button>
              </div>
            </div>
          )}

          {/* 5. PENDING_CLAIM: Unassigned — can process, deliver, or cancel */}
          {selectedOrder.status === 'PENDING_CLAIM' && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    handleUpdateStatus(selectedOrder.order_id, 'PROCESSING');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2.5 px-3 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/30 text-sky-300 text-xs font-semibold transition text-center flex items-center justify-center gap-1.5"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>Start Processing</span>
                </button>
                <button
                  onClick={() => {
                    handleUpdateStatus(selectedOrder.order_id, 'DELIVERED');
                    if (isModal) setShowMobileDetail(false);
                  }}
                  className="py-2.5 px-3 rounded-xl bg-brand-500 hover:bg-brand-400 text-xs font-bold text-dark-950 transition shadow-sm text-center flex items-center justify-center gap-1.5"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Mark Delivered</span>
                </button>
              </div>
              <button
                onClick={() => {
                  setCancellingOrder(selectedOrder);
                  setCancellationReason('');
                  if (isModal) setShowMobileDetail(false);
                }}
                className="w-full py-2 px-3 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-400 hover:text-rose-300 text-xs font-bold flex items-center justify-center gap-2 transition"
              >
                <Ban className="w-3.5 h-3.5" />
                <span>Cancel Order</span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col min-h-screen bg-slate-950">
      <Header
        title="DS Dukan Orders & Fulfillment"
        subtitle="Live tracking of top-ups & subscriptions, worker claims, customer dispatch, and cancellations"
      />

      <main className="p-4 sm:p-6 max-w-7xl mx-auto w-full space-y-4 sm:space-y-6 pb-20 lg:pb-6">
        {/* Filter & Search Bar */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-3.5 sm:p-4 rounded-2xl bg-dark-900/90 border border-slate-800/80 shadow-lg">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search Order ID, UID, Email, TrxID, Phone..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-10 pr-4 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-brand-500/50"
            />
          </div>

          {/* Status Tabs */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
            {['ALL', 'QUEUE', 'PENDING_CLAIM', 'CLAIMED', 'PROCESSING', 'DELIVERED', 'CANCELLED'].map((status) => {
              const isSelected = filterStatus === status;
              return (
                <button
                  key={status}
                  onClick={() => setFilterStatus(status)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition ${
                    isSelected
                      ? status === 'CANCELLED'
                        ? 'bg-rose-500 text-white shadow-sm'
                        : 'bg-brand-500 text-dark-950 shadow-sm'
                      : 'bg-slate-800/60 text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                >
                  {status === 'ALL' ? `ALL (${activeOrders.length})` : status.replace('_', ' ')}
                </button>
              );
            })}
          </div>
        </div>

        {/* Master-Detail Split Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Order List */}
          <div className="lg:col-span-2 space-y-3">
            {loading ? (
              <div className="py-16 text-center text-slate-500 text-xs">Loading orders...</div>
            ) : filteredOrders.length === 0 ? (
              <div className="py-16 text-center text-slate-500 text-xs bg-dark-900/50 rounded-2xl border border-slate-800/60">
                No orders match the selected filter criteria.
              </div>
            ) : (
              paginatedOrders.map((order) => {
                const isSelected = selectedOrder?.id === order.id || selectedOrder?.order_id === order.order_id;
                const playerUid = order.player_uid || order.delivery_address?.name || 'N/A';
                const isCancelled = order.status === 'CANCELLED';
                const productName = order.items?.[0]?.product_name || '';
                const accInfo = getAccountFieldInfo(playerUid, productName);

                return (
                  <div
                    key={order.id || order.order_id}
                    onClick={() => handleSelectOrder(order)}
                    className={`p-4 rounded-2xl border transition-all cursor-pointer ${
                      isSelected
                        ? isCancelled
                          ? 'bg-rose-950/20 border-rose-500/50 shadow-lg shadow-rose-500/5 ring-1 ring-rose-500/30'
                          : 'bg-slate-900 border-brand-500/50 shadow-lg shadow-brand-500/5 ring-1 ring-brand-500/30'
                        : isCancelled
                        ? 'bg-dark-900/60 border-rose-900/40 opacity-75 hover:opacity-100 hover:border-rose-800'
                        : 'bg-dark-900/90 border-slate-800/80 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-white">{order.order_id}</span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${statusBadgeClass(getDisplayStatus(order))}`}
                        >
                          {getDisplayStatus(order)}
                        </span>
                      </div>
                      <span className={`text-sm font-extrabold ${isCancelled ? 'text-slate-400 line-through' : 'text-brand-400'}`}>
                        ৳{order.total_amount}
                      </span>
                    </div>

                    <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-400">
                      <div className="flex items-center gap-1.5 font-mono text-emerald-400 truncate">
                        <span>{accInfo.emoji} {accInfo.labelEn}: <b className="text-emerald-300">{playerUid}</b></span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span>{order.delivery_phone}</span>
                      </div>
                      <div className="sm:col-span-2 flex items-center gap-2 flex-wrap text-[11px] text-slate-300">
                        <div className="flex items-center gap-1.5 shrink-0">
                          {getPaymentIcon(order.payment_method)}
                          <span className="font-semibold text-slate-200">{order.payment_method || 'bKash/Nagad/Rocket'}</span>
                        </div>
                        <span className="text-slate-600">|</span>
                        <div className="truncate">
                          <span>TrxID: </span>
                          <b className="font-mono text-emerald-400 font-semibold">{order.trx_id || 'N/A'}</b>
                        </div>
                        {order.invoice_id && (
                          <>
                            <span className="text-slate-600">|</span>
                            <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">ZiniPay Auto</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="mt-3 pt-2 border-t border-slate-800/60 flex items-center justify-between text-[11px] text-slate-400">
                      <span className="truncate pr-2">Worker: <b className="text-slate-200">{order.current_worker?.full_name || 'Unassigned (Waiting in Telegram)'}</b></span>
                      <div className="flex items-center gap-3 shrink-0">
                        <span>{new Date(order.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        {order.status === 'DELIVERED' ? (
                          <span className="text-[10px] text-emerald-400 font-semibold flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" />
                            Delivered
                          </span>
                        ) : order.status === 'CANCELLED' ? (
                          <span className="text-[10px] text-rose-400/80 font-medium flex items-center gap-1">
                            <Ban className="w-3 h-3" />
                            Cancelled
                          </span>
                        ) : (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setCancellingOrder(order);
                              setCancellationReason('');
                            }}
                            className="text-[10px] text-rose-400 hover:text-rose-300 hover:underline flex items-center gap-1"
                          >
                            <Ban className="w-3 h-3" />
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}

            {/* Pagination Controls */}
            {filteredOrders.length > 0 && (
              <div className="p-3.5 sm:p-4 rounded-2xl bg-dark-900/90 border border-slate-800/80 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
                <div className="text-slate-400 text-center sm:text-left">
                  Showing <span className="font-semibold text-white">{startIndex + 1}</span> to{' '}
                  <span className="font-semibold text-white">{Math.min(endIndex, filteredOrders.length)}</span> of{' '}
                  <span className="font-semibold text-white">{filteredOrders.length}</span> orders
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                    disabled={currentPage === 1}
                    className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-300 disabled:opacity-30 disabled:cursor-not-allowed transition"
                    title="Previous Page"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>

                  <div className="flex items-center gap-1">
                    {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
                      <button
                        key={pageNum}
                        onClick={() => setCurrentPage(pageNum)}
                        className={`w-8 h-8 rounded-xl text-xs font-bold transition ${
                          currentPage === pageNum
                            ? 'bg-brand-500 text-dark-950 shadow-sm'
                            : 'bg-slate-800/60 text-slate-400 hover:text-white hover:bg-slate-800'
                        }`}
                      >
                        {pageNum}
                      </button>
                    ))}
                  </div>

                  <button
                    onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                    disabled={currentPage === totalPages}
                    className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-300 disabled:opacity-30 disabled:cursor-not-allowed transition"
                    title="Next Page"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Desktop Order Detail Panel */}
          <div className="hidden lg:block space-y-4">
            {renderDetailPanel(false)}
          </div>
        </div>

        {/* Mobile Slide-up Order Detail Modal */}
        {showMobileDetail && selectedOrder && (
          <div className="lg:hidden fixed inset-0 bg-black/80 backdrop-blur-md z-50 flex items-end sm:items-center justify-center p-0 sm:p-4">
            <div className="w-full max-w-lg bg-dark-900 rounded-t-3xl sm:rounded-3xl border border-slate-800 shadow-2xl p-1 animate-in slide-in-from-bottom duration-200">
              <div className="w-12 h-1.5 bg-slate-700 rounded-full mx-auto my-2 sm:hidden"></div>
              {renderDetailPanel(true)}
            </div>
          </div>
        )}

        {/* Modal: Cancel Order Confirmation */}
        {cancellingOrder && (() => {
          const cancelProd = cancellingOrder.items?.[0]?.product_name || '';
          const cancelUid = cancellingOrder.player_uid || cancellingOrder.delivery_address?.name || 'N/A';
          const cancelAccInfo = getAccountFieldInfo(cancelUid, cancelProd);

          return (
            <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
              <div className="bg-dark-900 border border-slate-800 rounded-2xl w-full max-w-md p-5 sm:p-6 space-y-4 shadow-2xl">
                <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                  <div className="flex items-center gap-2 text-rose-400">
                    <ShieldAlert className="w-5 h-5" />
                    <h3 className="text-sm font-bold text-white">Cancel Order</h3>
                  </div>
                  <button
                    onClick={() => setCancellingOrder(null)}
                    className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
                  >
                    <XCircle className="w-4 h-4" />
                  </button>
                </div>

                <div className="space-y-3 text-xs">
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
                    <div className="text-slate-400">Order ID: <b className="text-white font-mono">{cancellingOrder.order_id}</b></div>
                    <div className="text-slate-400">{cancelAccInfo.labelEn}: <b className="text-emerald-400 font-mono break-all">{cancelUid}</b></div>
                    <div className="text-slate-400">Amount: <b className="text-brand-400">৳{cancellingOrder.total_amount}</b></div>
                  </div>

                  <form onSubmit={handleConfirmCancelOrder} className="space-y-3">
                    <div>
                      <label className="block font-semibold text-slate-300 mb-1.5">
                        Select or Write Cancellation Reason (Optional):
                      </label>
                      <div className="grid grid-cols-1 gap-1.5 mb-2">
                        {[
                          `${cancelAccInfo.labelEn} is invalid / not found`,
                          'Payment TrxID invalid or not received',
                          'Customer requested cancellation',
                          'Incorrect package selected by customer'
                        ].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => setCancellationReason(preset)}
                            className={`text-left text-[11px] p-2 rounded-lg border transition ${
                              cancellationReason === preset
                                ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                                : 'bg-slate-950 text-slate-400 border-slate-800/80 hover:text-white hover:border-slate-700'
                            }`}
                          >
                            • {preset}
                          </button>
                        ))}
                      </div>

                      <textarea
                        rows={2}
                        placeholder="Custom reason to notify the customer on WhatsApp..."
                        value={cancellationReason}
                        onChange={(e) => setCancellationReason(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-rose-500/50"
                      />
                    </div>

                    <p className="text-[11px] text-slate-400">
                      ⚠️ Cancelling will mark the order as <b className="text-rose-400">CANCELLED</b>, release any claimed worker in Telegram, and send a cancellation message to the customer on WhatsApp.
                    </p>

                    <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-800">
                      <button
                        type="button"
                        onClick={() => setCancellingOrder(null)}
                        className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-300 transition"
                      >
                        Back
                      </button>
                      <button
                        type="submit"
                        disabled={isCancelling}
                        className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white transition flex items-center gap-1.5 disabled:opacity-50"
                      >
                        {isCancelling ? 'Cancelling...' : 'Confirm Cancellation'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            </div>
          );
        })()}
        {/* Modal: Preview Midasbuy ORDER DETAILS Invoice */}
        {previewInvoice && (() => {
          const rows = previewInvoice.order.spark_receipt?.rows || [];
          const totalCards = Math.max(1, rows.length);
          const activeIdx = Math.min(previewInvoice.index, totalCards - 1);
          const previewUrl = `/api/orders/${encodeURIComponent(previewInvoice.order.order_id)}/invoice?index=${activeIdx}`;

          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
              onClick={() => setPreviewInvoice(null)}
            >
              <div
                className="w-full max-w-md rounded-2xl bg-dark-900 border border-slate-700/80 shadow-2xl overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between bg-slate-950/60">
                  <div className="flex items-center gap-2">
                    <FileImage className="w-4 h-4 text-indigo-400" />
                    <h3 className="text-xs font-bold text-white">
                      Invoice Preview — #{previewInvoice.order.order_id}
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreviewInvoice(null)}
                    className="p-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {totalCards > 1 && (
                  <div className="px-4 py-2 bg-slate-950/40 border-b border-slate-800 flex items-center gap-1.5 overflow-x-auto">
                    {rows.map((r, idx) => (
                      <button
                        key={`${r.order_number}-${idx}`}
                        type="button"
                        onClick={() => setPreviewInvoice({ order: previewInvoice.order, index: idx })}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition whitespace-nowrap ${
                          idx === activeIdx
                            ? 'bg-indigo-500 text-white'
                            : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        Receipt {idx + 1}/{totalCards} ({r.price} UC)
                      </button>
                    ))}
                  </div>
                )}

                <div className="p-4 flex justify-center bg-slate-950/80">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    key={previewUrl}
                    src={previewUrl}
                    alt={`Order Details Invoice ${activeIdx + 1}`}
                    className="max-h-[65vh] w-auto rounded-xl border border-slate-800 shadow-lg"
                  />
                </div>

                <div className="px-4 py-3 border-t border-slate-800 flex items-center justify-between gap-2 bg-slate-950/60">
                  <button
                    type="button"
                    onClick={() => setPreviewInvoice(null)}
                    className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-300 transition"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResendSparkInvoice(previewInvoice.order.order_id)}
                    disabled={resendingInvoiceId === previewInvoice.order.order_id}
                    className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      {resendingInvoiceId === previewInvoice.order.order_id
                        ? 'Sending to WhatsApp...'
                        : 'Resend to WhatsApp'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
      </main>
    </div>
  );
}

