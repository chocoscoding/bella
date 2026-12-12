import { rest } from './clover/client.js';
import { menuCopy } from '../data/menu-copy.js';
import { AppError } from '../utils/errors.js';
import { staffModifiers } from '../config/index.js';
import type { Brand, BrandId } from '../types/brand.js';
import type { CloverCategory, CloverItem, CloverModifierGroup, CloverTaxRate } from '../types/clover.js';
import type { Menu, MenuItem, MenuSection } from '../types/menu.js';
import type { CartItemInput, PricedCart, PricedLine, PricedModifier } from '../types/order.js';

const TTL = 60_000;
const cache = new Map<BrandId, { at: number; menu?: Menu; pending?: Promise<Menu> }>();

/**
 * The brand's orderable menu, built from Clover inventory: items, categories,
 * modifier groups, tags and tax rates. Clover is the source of truth for names,
 * prices, availability and options; data/menu-copy.ts adds descriptions and photos.
 */
export async function getMenu(brand: Brand, { fresh = false } = {}): Promise<Menu> {
  const hit = cache.get(brand.id);
  if (!fresh && hit?.menu && Date.now() - hit.at < TTL) return hit.menu;
  const pending = hit?.pending || buildMenu(brand);
  cache.set(brand.id, { at: hit?.at ?? 0, menu: hit?.menu, pending });
  try {
    const menu = await pending;
    cache.set(brand.id, { at: Date.now(), menu });
    return menu;
  } catch (err) {
    if (hit?.menu) {
      cache.set(brand.id, { at: hit.at, menu: hit.menu });
      return hit.menu; // serve stale during a Clover outage
    }
    cache.delete(brand.id);
    throw err;
  }
}

/**
 * Keeps the POS menu number (customers order by it, e.g. "01. Special Lunch") and only
 * tidies the text: one space after a numbered prefix ("01.One Egg" -> "01. One Egg"),
 * single spaces, and no trailing dash ("92. Fajitas-" -> "92. Fajitas").
 */
/** POS group names that read as jargon to guests get a plain label (Clover is unchanged). */
const guestGroupName = (name: string) => (/^standard mods?$/i.test(name.trim()) ? 'Preferences' : name.trim());

/** True for POS workflow flags ("Rush!!!", "See Server", "**To Go**") that guests shouldn't see. */
export const isStaffModifier = (name: string) => staffModifiers.test(name.trim());

export function displayName(name: string): string {
  const cleaned = name
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(#?\d+[a-z]?\.)(?=\S)/i, '$1 ')
    .replace(/\s*-+$/, '')
    .trim();
  return cleaned || name.trim();
}


async function buildMenu(brand: Brand): Promise<Menu> {
  const api = rest(brand);
  const [items, groups, taxRates, categories] = await Promise.all([
    api.all<CloverItem>('/items?expand=categories,tags,modifierGroups,taxRates,itemStock,menuItem'),
    api.all<CloverModifierGroup>('/modifier_groups?expand=modifiers'),
    api.all<CloverTaxRate>('/tax_rates'),
    api.all<CloverCategory>('/categories'),
  ]);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const defaultTaxes = taxRates.filter((t) => t.isDefault);
  const tagName = brand.tag.toLowerCase();

  const shownCategories = new Set(categories.filter((c) => !c.deleted && !brand.excludeCategories.test(c.name)).map((c) => c.id));
  const tagNames = (i: CloverItem) => (i.tags?.elements || []).map((t) => t.name.toLowerCase());

  // Online: visible, fixed and non-zero price, in at least one shown category, no excluded tag.
  const rawNames = new Map(items.map((i) => [i.id, i.name]));
  const sortKey = (m: MenuItem) => m.sku || rawNames.get(m.id) || m.name;
  const menuItems: MenuItem[] = items
    .filter((i) => !i.deleted && !i.hidden && i.priceType === 'FIXED' && i.price > 0)
    .filter((i) => !tagName || tagNames(i).includes(tagName))
    .filter((i) => !tagNames(i).some((t) => brand.excludeTags.includes(t)))
    .filter((i) => i.categories?.elements?.some((c) => shownCategories.has(c.id)))
    .map((i) => {
      const copy = (i.sku && menuCopy[i.sku]) || undefined;
      const name = displayName(i.name);
      const inStock = !i.autoManage || (i.itemStock?.quantity ?? 0) > 0;
      return {
        id: i.id,
        sku: i.sku || null,
        name,
        price: i.price,
        available: i.available !== false && inStock,
        // Clover's online-menu copy (dashboard: item -> online ordering) wins; the local copy
        // file only fills gaps (it is keyed by SKU and mostly covers the sandbox seed).
        description: (i.menuItem?.description || i.description || copy?.description || '').trim(),
        // Only Clover-hosted https photos; the seed's site-relative paths don't exist on the sites.
        image: i.menuItem?.imageFilename?.startsWith('https://') ? i.menuItem.imageFilename : null,
        categoryIds: (i.categories?.elements || []).map((c) => c.id).filter((id) => shownCategories.has(id)),
        taxRates: (i.defaultTaxRates ? defaultTaxes : i.taxRates?.elements || []).map(({ id, name, rate }) => ({ id, name, rate })),
        modifierGroups: (i.modifierGroups?.elements || [])
          .map((ref) => groupById.get(ref.id))
          .filter((g): g is CloverModifierGroup => Boolean(g && !g.deleted))
          .map((g) => ({
            id: g.id,
            name: guestGroupName(g.name),
            min: g.minRequired || 0,
            max: g.maxAllowed || null,
            options: (g.modifiers?.elements || [])
              .filter((m) => m.available !== false && !isStaffModifier(m.name))
              .map((m) => ({ id: m.id, name: m.name.trim(), price: m.price || 0 })),
          }))
          // A group left with nothing guests can pick (all staff-only) is dropped.
          .filter((g) => g.options.length > 0),
      };
    })
    // Keep the POS numbering order: by SKU, else by the original numbered name.
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b), undefined, { numeric: true }));

  const used = new Set(menuItems.flatMap((i) => i.categoryIds));
  const sections: MenuSection[] = categories
    .filter((c) => !c.deleted && used.has(c.id))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
    .map((c) => ({ id: c.id, name: c.name, itemIds: menuItems.filter((i) => i.categoryIds.includes(c.id)).map((i) => i.id) }));
  return { brand: brand.id, sections, items: menuItems, updatedAt: new Date().toISOString() };
}

/**
 * Tax the way Clover charges it: once per tax rate, on the subtotal of the
 * lines that carry that rate, rounded half up. Summing per-line rounded tax
 * drifts a cent or two above Clover's amount on larger carts, which then
 * fails to match the payment (orders BC-6ER88Y, BC-UFB5PS, BC-RCK45Z).
 */
export function orderTax(lines: Pick<PricedLine, 'lineTotal' | 'taxRates'>[]): number {
  const byRate = new Map<string, { rate: number; taxable: number }>();
  for (const line of lines)
    for (const t of line.taxRates) {
      const key = t.id || `${t.name}:${t.rate}`;
      const entry = byRate.get(key) ?? { rate: t.rate, taxable: 0 };
      entry.taxable += line.lineTotal;
      byRate.set(key, entry);
    }
  return [...byRate.values()].reduce((sum, { rate, taxable }) => sum + Math.round((taxable * rate) / 10_000_000), 0);
}

/** Why a bag line can't be ordered as it is. The site uses `code` to offer the fix. */
export type CartProblemCode = 'item_unavailable' | 'sold_out' | 'option_unavailable' | 'choose_options';

export interface CartProblem {
  /** Position of the line in the request's `items`. */
  index: number;
  itemId: string;
  code: CartProblemCode;
  message: string;
  /** For option_unavailable: the option ids the menu no longer offers. */
  modifierIds?: string[];
}

class LineProblem extends Error {
  constructor(public code: CartProblemCode, message: string, public modifierIds?: string[]) {
    super(message);
  }
}

/**
 * Prices a cart against the live menu. Never trusts client prices.
 * Shape checks (types, quantity range, note length) happen in the validator;
 * this enforces the menu rules: item exists, in stock, valid options.
 * Every line is checked, and all problems are returned together in one 422
 * (`problems`, plus `code`/`itemId` of the first for older clients).
 */
export function priceCart(menu: Menu, cartItems: CartItemInput[]): PricedCart {
  const byId = new Map(menu.items.map((i) => [i.id, i]));
  const problems: CartProblem[] = [];

  const priceLine = (entry: CartItemInput): PricedLine => {
    const item = byId.get(entry.itemId);
    if (!item) throw new LineProblem('item_unavailable', 'An item in your cart is no longer on the menu. Please remove it.');
    if (!item.available) throw new LineProblem('sold_out', `${item.name} is sold out right now. Please remove it.`);
    const chosen = new Set(entry.modifierIds || []);
    const offered = new Set(item.modifierGroups.flatMap((g) => g.options.map((o) => o.id)));
    const stale = [...chosen].filter((id) => !offered.has(id));
    if (stale.length)
      throw new LineProblem('option_unavailable', `An option you picked for ${item.name} isn’t available anymore. Please choose again.`, stale);
    const modifiers: PricedModifier[] = [];
    for (const group of item.modifierGroups) {
      const picks = group.options.filter((o) => chosen.has(o.id));
      if (picks.length < group.min) throw new LineProblem('choose_options', `Choose ${group.name.toLowerCase()} for ${item.name}.`);
      if (group.max && picks.length > group.max)
        throw new LineProblem('choose_options', `Choose up to ${group.max} for ${group.name.toLowerCase()} on ${item.name}.`);
      for (const p of picks) modifiers.push({ ...p, groupName: group.name });
    }
    const unitPrice = item.price + modifiers.reduce((s, m) => s + m.price, 0);
    const lineTotal = unitPrice * entry.quantity;
    const rate = item.taxRates.reduce((s, t) => s + t.rate, 0);
    return {
      itemId: item.id,
      name: item.name,
      modifiers,
      note: entry.note || '',
      quantity: entry.quantity,
      unitPrice,
      lineTotal,
      tax: Math.round((lineTotal * rate) / 10_000_000),
      taxRates: item.taxRates,
    };
  };

  const lines: PricedLine[] = [];
  cartItems.forEach((entry, index) => {
    try {
      lines.push(priceLine(entry));
    } catch (err) {
      if (!(err instanceof LineProblem)) throw err;
      problems.push({ index, itemId: entry.itemId, code: err.code, message: err.message, ...(err.modifierIds && { modifierIds: err.modifierIds }) });
    }
  });
  if (problems.length) {
    const [first] = problems as [CartProblem];
    const message = problems.length === 1 ? first.message : `${problems.length} items in your cart need a quick look before you can order.`;
    throw new AppError(422, message, { code: first.code, itemId: first.itemId, problems });
  }

  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const tax = orderTax(lines);
  return { lines, subtotal, tax, total: subtotal + tax };
}
