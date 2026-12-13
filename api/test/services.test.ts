import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { priceCart } from '../src/services/menu.service.js';
import { pickupWindow } from '../src/services/hours.service.js';
import { verifyCloverSignature } from '../src/services/webhook.service.js';
import { toCheckoutLineItems } from '../src/services/checkout.service.js';
import { brands } from '../src/config/index.js';
import { AppError } from '../src/utils/errors.js';
import type { Menu } from '../src/types/menu.js';

const salesTax = { id: 'TAX', name: 'Sales Tax', rate: 900_000 }; // 9%
const menu: Menu = {
  brand: 'mexican',
  updatedAt: '',
  sections: [],
  items: [
    {
      id: 'TACOS', sku: 'mex-01', name: 'Tacos', price: 1299, available: true, description: '', image: null, categoryIds: [],
      taxRates: [salesTax],
      modifierGroups: [
        { id: 'P', name: 'Protein', min: 1, max: 1, options: [{ id: 'CHK', name: 'Chicken', price: 0 }, { id: 'STK', name: 'Steak', price: 200 }] },
        { id: 'X', name: 'Extras', min: 0, max: 2, options: [{ id: 'G', name: 'Guac', price: 250 }, { id: 'J', name: 'Jalapeños', price: 75 }, { id: 'C', name: 'Cheese', price: 150 }] },
      ],
    },
    { id: 'GONE', sku: null, name: 'Flan', price: 500, available: false, description: '', image: null, categoryIds: [], taxRates: [], modifierGroups: [] },
  ],
};

test('priceCart prices modifiers and Clover tax server-side', () => {
  const cart = priceCart(menu, [{ itemId: 'TACOS', quantity: 2, modifierIds: ['STK', 'G'], note: 'no onions' }]);
  assert.equal(cart.lines[0]!.unitPrice, 1299 + 200 + 250);
  assert.equal(cart.subtotal, 3498);
  assert.equal(cart.tax, 315); // 9% of 34.98, rounded
  assert.equal(cart.total, 3813);
});

test('priceCart enforces required and maximum options', () => {
  assert.throws(() => priceCart(menu, [{ itemId: 'TACOS', quantity: 1 }]), /Choose protein/);
  assert.throws(() => priceCart(menu, [{ itemId: 'TACOS', quantity: 1, modifierIds: ['CHK', 'G', 'J', 'C'] }]), /up to 2/);
  assert.throws(() => priceCart(menu, [{ itemId: 'TACOS', quantity: 1, modifierIds: ['CHK', 'NOPE'] }]), /isn’t available anymore/);
});

test('cart tax matches Clover: one rounding per rate on the subtotal, not per line', async () => {
  const { orderTax } = await import('../src/services/menu.service.js');
  const rate = { id: 'ST', name: 'Sales Tax', rate: 887_500 }; // 8.875%
  const line = (lineTotal: number) => ({ lineTotal, taxRates: [rate] });
  // BC-6ER88Y: Clover charged $4.54 tax; per-line rounding gave $4.55.
  assert.equal(orderTax([795, 1420, 1416, 1487].map(line)), 454);
  // BC-UFB5PS: Clover $2.43, per-line $2.45.
  assert.equal(orderTax([333, 333, 1282, 795].map(line)), 243);
  // BC-RCK45Z: Clover $2.91, per-line $2.92.
  assert.equal(orderTax([2769, 513].map(line)), 291);
  // An untaxed line adds nothing.
  assert.equal(orderTax([line(1000), { lineTotal: 500, taxRates: [] }]), 89);
});

test('priceCart reports every bad line with a code the site can act on', () => {
  const cart = [
    { itemId: 'TACOS', quantity: 1, modifierIds: ['CHK'] },
    { itemId: 'TACOS', quantity: 1, modifierIds: ['CHK', 'OLD'] },
    { itemId: 'GONE', quantity: 1 },
    { itemId: 'NOPE', quantity: 1 },
    { itemId: 'TACOS', quantity: 1 },
  ];
  assert.throws(
    () => priceCart(menu, cart),
    (e) => {
      assert.ok(e instanceof AppError && e.status === 422);
      assert.equal(e.details?.code, 'option_unavailable');
      assert.equal(e.details?.itemId, 'TACOS');
      assert.deepEqual(
        (e.details?.problems as { index: number; code: string; modifierIds?: string[] }[]).map(({ index, code, modifierIds }) => ({ index, code, modifierIds })),
        [
          { index: 1, code: 'option_unavailable', modifierIds: ['OLD'] },
          { index: 2, code: 'sold_out', modifierIds: undefined },
          { index: 3, code: 'item_unavailable', modifierIds: undefined },
          { index: 4, code: 'choose_options', modifierIds: undefined },
        ],
      );
      assert.match(e.message, /4 items in your cart/);
      return true;
    },
  );
});

test('priceCart rejects unknown and sold-out items with a 422', () => {
  assert.throws(() => priceCart(menu, [{ itemId: 'NOPE', quantity: 1 }]), (e) => e instanceof AppError && e.status === 422);
  assert.throws(() => priceCart(menu, [{ itemId: 'GONE', quantity: 1 }]), /sold out/);
});

test('pickupWindow: open at noon ET, quarter-hour slots after prep time', () => {
  const noonEt = new Date('2026-11-04T17:00:00Z'); // Wednesday 12:00 EST
  const w = pickupWindow(brands.mexican, noonEt);
  assert.equal(w.openNow, true);
  assert.equal(w.slots[0]!.label, 'Today, 12:30 PM');
  assert.ok(w.slots.every((s) => new Date(s.at).getUTCMinutes() % 15 === 0));
});

test('pickupWindow: closed early morning offers only later slots', () => {
  const early = new Date('2026-11-04T12:00:00Z'); // 7:00 EST, Mexican opens 11:00
  const w = pickupWindow(brands.mexican, early);
  assert.equal(w.openNow, false);
  assert.equal(w.slots[0]!.label, 'Today, 11:30 AM');
});

test('verifyCloverSignature accepts a valid signature and rejects tampering or replay', () => {
  const secret = 'whsec_test';
  const body = '{"type":"PAYMENT","status":"APPROVED","id":"P1","data":"S1"}';
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  assert.equal(verifyCloverSignature(body, `t=${t},v1=${v1}`, secret), true);
  assert.equal(verifyCloverSignature(body + ' ', `t=${t},v1=${v1}`, secret), false);
  assert.equal(verifyCloverSignature(body, `t=${t},v1=${v1}`, secret, (t + 3600) * 1000), false);
  assert.equal(verifyCloverSignature(body, undefined, secret), false);
});

test('displayName keeps POS menu numbers and tidies spacing and trailing dashes', async () => {
  const { displayName } = await import('../src/services/menu.service.js');
  assert.equal(displayName('01.One Egg Wit Achoice Bacon Or Sausage'), '01. One Egg Wit Achoice Bacon Or Sausage');
  assert.equal(displayName('01. Special Lunch'), '01. Special Lunch');
  assert.equal(displayName('108. Quesadilla Texana'), '108. Quesadilla Texana');
  assert.equal(displayName('92. Fajitas-'), '92. Fajitas');
  assert.equal(displayName('#111 Scampi'), '#111 Scampi');
  assert.equal(displayName('107  Burrito Pastor'), '107 Burrito Pastor');
  assert.equal(displayName('304A 1/2 Biscuit Gravy'), '304A 1/2 Biscuit Gravy');
  assert.equal(displayName('3 Tacos'), '3 Tacos');
  assert.equal(displayName('Carnitas Tacos'), 'Carnitas Tacos');
});

test('checkout lines send each tax rate as { id, name, rate }', () => {
  const cart = priceCart(menu, [{ itemId: 'TACOS', quantity: 2, modifierIds: ['CHK'], note: '' }]);
  const [line] = toCheckoutLineItems(cart, 'BC-TEST01');
  // Clover only reads `id`; any other field name makes payment fail with
  // "Referenced tax rate does not exist: null".
  assert.deepEqual(line.taxRates, [{ id: 'TAX', name: 'Sales Tax', rate: 900_000 }]);
  assert.equal(line.note?.startsWith('BC-TEST01'), true);
});

test('staff-only POS modifiers are hidden from guests', async () => {
  const { isStaffModifier } = await import('../src/services/menu.service.js');
  for (const staff of ['**Allergy**', '**To Go**', 'As App', 'As Entree', 'Open Item', 'On the Fly', 'Rush!!!', 'See Server', 'Split Plate', ' Rush ']) {
    assert.equal(isStaffModifier(staff), true, staff);
  }
  for (const guest of ['No Added Salt', 'Vegan', 'Well Done', 'Xt Crispy', 'No Salsa ', 'No Rice', 'Xtra Verde', 'Carnitas']) {
    assert.equal(isStaffModifier(guest), false, guest);
  }
});

test('printForKitchen sends the Clover order to print and reports failures without throwing', async () => {
  const { printForKitchen } = await import('../src/services/kitchen.service.js');
  const brand = brands.mexican;
  const realFetch = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  try {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 'PE1', orderRef: { id: 'ORD1' }, state: 'CREATED' }), { status: 200 });
    }) as typeof fetch;
    assert.deepEqual(await printForKitchen(brand, 'ORD1'), { eventId: 'PE1', state: 'CREATED' });
    assert.match(calls[0].url, /\/v3\/merchants\/[^/]*\/print_event$/);
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { orderRef: { id: 'ORD1' } });

    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })) as typeof fetch;
    const failed = await printForKitchen(brand, 'ORD1');
    assert.match(failed.error ?? '', /print_event failed \(401\)/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('linked checkout lines use the Clover menu item, with paid extras on their own line', () => {
  const cart = priceCart(menu, [
    { itemId: 'TACOS', quantity: 2, modifierIds: ['STK', 'G'], note: 'no onions' },
    { itemId: 'TACOS', quantity: 1, modifierIds: ['CHK'], note: '' },
  ]);
  const lines = toCheckoutLineItems(cart, 'BC-TEST01', true);
  const tax = [{ id: 'TAX', name: 'Sales Tax', rate: 900_000 }];
  assert.deepEqual(lines, [
    // Clover rejects itemRefUuid together with name/price, so the item line has neither.
    { itemRefUuid: 'TACOS', unitQty: 2, note: 'BC-TEST01 — Steak, Guac — no onions', taxRates: tax },
    { name: 'Tacos extras: Steak, Guac', price: 450, unitQty: 2, taxRates: tax },
    { itemRefUuid: 'TACOS', unitQty: 1, note: 'Chicken', taxRates: tax },
  ]);
  // Clover charges the menu price plus the extras line: the same subtotal we quoted.
  assert.equal(2 * 1299 + 2 * 450 + 1299, cart.subtotal);

  const plain = toCheckoutLineItems(cart, 'BC-TEST01', false);
  assert.equal(plain.length, 2);
  assert.equal(plain[0]!.name, 'Tacos · Steak · Guac');
  assert.equal(plain[0]!.price, 1749);
  assert.equal(plain.some((l) => 'itemRefUuid' in l), false);
});

test('payment line-shape fallback follows how the checkout lines were sent', async () => {
  const { expectedLineShape } = await import('../src/services/payment.service.js');
  const cart = priceCart(menu, [
    { itemId: 'TACOS', quantity: 2, modifierIds: ['STK', 'G'], note: '' },
    { itemId: 'TACOS', quantity: 1, modifierIds: ['CHK'], note: '' },
  ]);
  const order = (linkedItems: boolean) => ({ lines: cart.lines, checkout: { sessionId: '', href: '', createdTime: '', expirationTime: '', redirects: true, linkedItems } });
  assert.equal(expectedLineShape(order(true)), ['1299x2', '450x2', '1299x1'].sort().join());
  assert.equal(expectedLineShape(order(false)), ['1749x2', '1299x1'].sort().join());
});
