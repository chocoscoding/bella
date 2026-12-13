// Shapes of the Clover API responses this service reads. Only fields we use are listed.

export interface CloverList<T> {
  elements?: T[];
  href?: string;
}

export interface CloverRef {
  id: string;
}

export interface CloverTaxRate {
  id: string;
  name: string;
  rate: number; // 100000 = 1%
  isDefault?: boolean;
}

export interface CloverModifier {
  id: string;
  name: string;
  price?: number;
  available?: boolean;
}

export interface CloverModifierGroup {
  id: string;
  name: string;
  minRequired?: number;
  maxAllowed?: number;
  deleted?: boolean;
  modifiers?: CloverList<CloverModifier>;
}

export interface CloverCategory {
  id: string;
  name: string;
  sortOrder?: number;
  deleted?: boolean;
}

export interface CloverTag {
  id: string;
  name: string;
}

export interface CloverItem {
  id: string;
  name: string;
  sku?: string;
  price: number;
  priceType: 'FIXED' | 'VARIABLE' | 'PER_UNIT';
  hidden?: boolean;
  deleted?: boolean;
  available?: boolean;
  autoManage?: boolean;
  defaultTaxRates?: boolean;
  itemStock?: { quantity?: number };
  categories?: CloverList<CloverCategory>;
  tags?: CloverList<CloverTag>;
  modifierGroups?: CloverList<CloverRef>;
  taxRates?: CloverList<CloverTaxRate>;
  /** Online-menu copy set in the Clover dashboard (expand=menuItem). */
  description?: string;
  menuItem?: { description?: string; imageFilename?: string; enabled?: boolean };
}

export interface CloverCustomer {
  id: string;
  firstName?: string;
  lastName?: string;
  phoneNumbers?: CloverList<{ id: string; phoneNumber: string }>;
}

/** A print job from POST /print_event. Finished jobs are discarded by Clover. */
export interface CloverPrintEvent {
  id: string;
  orderRef: { id: string };
  deviceRef?: { id: string };
  state: 'CREATED' | 'PRINTING' | 'FAILED' | 'DONE';
}

export interface CloverOrderType {
  id: string;
  label: string;
}

export interface CloverLineItem {
  id: string;
  name: string;
  price: number;
  note?: string;
}

export interface CloverPayment {
  id: string;
  amount: number;
  tipAmount?: number;
  result: 'SUCCESS' | 'FAIL' | 'INITIATED' | 'VOIDED' | 'VOIDING' | 'AUTH' | string;
  createdTime: number;
  order?: CloverRef;
  cardTransaction?: { cardType?: string; last4?: string };
}

export interface CloverMerchant {
  id: string;
  name: string;
  defaultCurrency?: string;
  address?: Record<string, string>;
}

/** POST /invoicingcheckoutservice/v1/checkouts response. */
export interface CheckoutSession {
  href: string;
  checkoutSessionId: string;
  createdTime: string;
  expirationTime: string;
}

/**
 * A Hosted Checkout line: either a Clover menu item (`itemRefUuid`, Clover takes
 * its name and price) or a plain line (`name` + `price`). Clover rejects both at once.
 */
export interface CheckoutLineItem {
  itemRefUuid?: string;
  name?: string;
  price?: number;
  unitQty: number;
  note?: string;
  /** `id` must be one of the merchant's tax rates; Clover builds the paid order from it. */
  taxRates?: { id: string; name: string; rate: number }[];
}

export interface CheckoutRedirectUrls {
  success: string;
  failure: string;
  cancel: string;
}

/**
 * Hosted Checkout webhook body. `id` is the payment id. Clover sends the
 * session as `checkoutSessionId` (seen in production, Dec 2026); older docs
 * call it `data`, so both are read.
 */
export interface CheckoutWebhookEvent {
  type: 'PAYMENT' | string;
  status: 'APPROVED' | 'DECLINED' | string;
  id: string;
  checkoutSessionId?: string;
  data?: string;
  merchantId?: string;
  message?: string;
  createdTime?: number;
}

export interface EcommRefund {
  id: string;
  amount: number;
  charge: string;
  status: string;
}
