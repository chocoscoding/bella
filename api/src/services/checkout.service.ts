import { hostedCheckout } from './clover/client.js';
import { checkoutLinksItems } from '../config/index.js';
import type { Brand } from '../types/brand.js';
import type { CheckoutLineItem, CheckoutRedirectUrls, CheckoutSession } from '../types/clover.js';
import type { CustomerInput, PricedCart, PricedLine } from '../types/order.js';

interface SessionInput {
  ref: string;
  customer: CustomerInput;
  cart: PricedCart;
  redirectUrls: CheckoutRedirectUrls | null;
}

/**
 * Opens a Clover Hosted Checkout session. See toCheckoutLineItems for how cart
 * lines become checkout lines.
 */
export function createCheckoutSession(brand: Brand, { ref, customer, cart, redirectUrls }: SessionInput) {
  const lineItems = toCheckoutLineItems(cart, ref);
  return hostedCheckout(brand)<CheckoutSession>('/checkouts', {
    customer: { firstName: customer.firstName, lastName: customer.lastName, email: customer.email, phoneNumber: customer.phone },
    shoppingCart: { lineItems },
    ...(redirectUrls && { redirectUrls }),
  });
}

/** What modifiers add to one unit of a line. */
export const extrasPrice = (l: Pick<PricedLine, 'modifiers'>) => l.modifiers.reduce((s, m) => s + m.price, 0);

/**
 * Cart lines as Hosted Checkout line items.
 *
 * Linked (default): each line is the Clover menu item itself (`itemRefUuid`),
 * so the paid order keeps the item's labels and Clover prints it at the right
 * kitchen station. Clover then uses the menu price and won't take ours, so
 * paid extras go on their own plain line, and the picks are in the item's note
 * for the kitchen. Plain: one line per cart line with modifiers folded into
 * the name and price (no kitchen routing).
 */
export function toCheckoutLineItems(cart: PricedCart, ref: string, linkItems = checkoutLinksItems): CheckoutLineItem[] {
  return cart.lines.flatMap((l, i) => {
    // Clover's field is `id`. Anything else is ignored, and payment then fails with
    // "Referenced tax rate does not exist: null" when Clover creates the order.
    const taxRates = l.taxRates.filter((t) => t.id).map((t) => ({ id: t.id, name: t.name, rate: t.rate }));
    // The first note carries our reference so the paid order can be matched without a webhook.
    const noteOf = (...parts: string[]) => [i === 0 ? ref : '', ...parts].filter(Boolean).join(' — ').slice(0, 255) || undefined;
    const picks = l.modifiers.map((m) => m.name);
    const extras = extrasPrice(l);
    if (!linkItems || extras < 0) {
      return [{ name: [l.name, ...picks].join(' · ').slice(0, 127), price: l.unitPrice, unitQty: l.quantity, note: noteOf(l.note), taxRates }];
    }
    const lines: CheckoutLineItem[] = [{ itemRefUuid: l.itemId, unitQty: l.quantity, note: noteOf(picks.join(', '), l.note), taxRates }];
    if (extras > 0) {
      const paid = l.modifiers.filter((m) => m.price > 0).map((m) => m.name);
      lines.push({ name: `${l.name} extras: ${paid.join(', ')}`.slice(0, 127), price: extras, unitQty: l.quantity, taxRates });
    }
    return lines;
  });
}

/** Clover only accepts https redirect URLs; local dev opens checkout in a new tab instead. */
export function redirectUrlsFor(brand: Brand, ref: string): CheckoutRedirectUrls | null {
  if (!brand.siteUrl.startsWith('https://')) return null;
  const status = `${brand.siteUrl}/order/status?ref=${ref}`;
  return { success: status, failure: `${status}&result=failed`, cancel: `${brand.siteUrl}/order?cancelled=${ref}` };
}
