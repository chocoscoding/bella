import { rest, ecomm } from './clover/client.js';
import type { Brand } from '../types/brand.js';
import type { CloverLineItem, CloverList, CloverPayment, EcommRefund } from '../types/clover.js';
import type { Order } from '../types/order.js';

export function getPayment(brand: Brand, paymentId: string) {
  return rest(brand).get<CloverPayment>(`/payments/${paymentId}?expand=order,cardTransaction`);
}

/**
 * Finds the Clover payment for a hosted checkout session when no webhook has
 * arrived (local development). Looks at successful payments created after the
 * session for the same amount, then matches our reference in a line-item note,
 * falling back to an exact line-item match.
 */
export async function findCheckoutPayment(brand: Brand, order: Order, claimed: Set<string>): Promise<CloverPayment | null> {
  const api = rest(brand);
  const since = Date.parse(order.checkout.createdTime) - 60_000;
  const filter = encodeURIComponent(`createdTime>=${since}`);
  const { elements = [] } = await api.get<CloverList<CloverPayment>>(`/payments?filter=${filter}&expand=order&limit=50`);
  for (const p of elements) {
    if (p.result !== 'SUCCESS' || claimed.has(p.id)) continue;
    if (await paymentMatchesOrder(brand, p, order)) return p;
  }
  return null;
}

/** Cents Clover's charged amount may differ from our total (tax rounding). */
const AMOUNT_TOLERANCE_CENTS = 5;

/**
 * True when a Clover payment is the one for our order: about the same amount
 * (before tip), and its Clover order carries our reference in a line-item note
 * or has exactly our lines.
 */
export async function paymentMatchesOrder(brand: Brand, payment: CloverPayment, order: Order): Promise<boolean> {
  if (!payment.order?.id) return false;
  // Clover computes tax itself, so its amount can differ from ours by a few cents
  // (older orders were priced with per-line tax rounding). Our reference in a
  // line note is proof on its own; the amount only narrows the line-shape fallback.
  const amountGap = Math.abs(payment.amount - (payment.tipAmount || 0) - order.totals.total);
  if (amountGap > AMOUNT_TOLERANCE_CENTS) return false;
  const lines = await rest(brand).all<CloverLineItem>(`/orders/${payment.order.id}/line_items`);
  if (lines.some((l) => l.note?.includes(order.ref))) return true;
  const want = order.lines.map((l) => `${l.unitPrice}x${l.quantity}`).sort().join();
  const counts = new Map<number, Map<string, number>>();
  for (const l of lines) {
    const byName = counts.get(l.price) ?? new Map<string, number>();
    byName.set(l.name, (byName.get(l.name) ?? 0) + 1);
    counts.set(l.price, byName);
  }
  const have = [...counts].flatMap(([price, byName]) => [...byName.values()].map((n) => `${price}x${n}`)).sort().join();
  return want === have;
}

/** Ecommerce API view of an order (status, amounts, charges). */
export function getEcommOrder(brand: Brand, cloverOrderId: string) {
  return ecomm(brand).get<Record<string, unknown>>(`/v1/orders/${cloverOrderId}`);
}

/** Full refund of a charge through the Ecommerce API. */
export function refundCharge(brand: Brand, paymentId: string, reason: string, idempotencyKey: string) {
  return ecomm(brand).post<EcommRefund>('/v1/refunds', { charge: paymentId, reason }, { 'idempotency-key': idempotencyKey });
}
