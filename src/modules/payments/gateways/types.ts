export type GatewayOrder = { id: string; item: string; currency: "INR" | "USD"; total: number; email?: string; name?: string };

/** What the browser needs to take the payment (or approve a mandate). */
export type CheckoutPayload =
  | {
      kind: "razorpay";
      keyId: string;
      orderId: string;
      amount: number;
      currency: "INR";
      name: string;
      description: string;
      prefill: { name?: string; email?: string };
      /** Set when the payment also sets up a saved card or UPI AutoPay mandate. */
      customerId?: string;
      recurring?: boolean;
    }
  | { kind: "stripe"; url: string }
  | { kind: "mock" };

/** A payment event from a webhook, reduced to what Pebblo acts on. */
export type GatewayEvent =
  | { type: "paid"; providerOrderId: string; paymentId: string }
  | { type: "failed" | "expired"; providerOrderId: string; reason: string }
  /** A saved-method setup finished paying (Razorpay's ₹1 authorisation, Stripe's setup session): check it. */
  | { type: "setup_done"; setupId: string; proof: Record<string, string> }
  /** The gateway changed a saved method's state (Razorpay token.* events). */
  | { type: "method"; methodId: string; status: "active" | "failed" | "removed"; reason?: string }
  | { type: "ignored" };

export type MethodKind = "card" | "upi";

export interface SetupInput {
  ref: string;
  kind: MethodKind;
  currency: "INR" | "USD";
  /** The most one renewal may charge, in whole rupees or dollars (Razorpay mandates need it). */
  maxAmount: number;
  email?: string;
  name?: string;
}

/** A saved method as the gateway reports it. */
export type SavedMethod = { customerId: string; methodId: string; label: string; status: "active" | "pending"; email?: string; contact?: string };

export interface ChargeInput {
  id: string;
  item: string;
  currency: "INR" | "USD";
  total: number;
  customerId: string;
  methodId: string;
  kind: MethodKind;
  email?: string;
  contact?: string;
}

/** paid: settled now. pending: the gateway settles it later and says so by webhook. */
export type ChargeResult = { providerOrderId: string } & ({ paid: string } | { pending: true } | { failed: string });

export interface Gateway {
  name: "razorpay" | "stripe" | "mock";
  create(order: GatewayOrder): Promise<{ providerOrderId: string; checkout: CheckoutPayload }>;
  /** Checks a payment the browser says succeeded. Returns the payment id, or null if it is not paid. */
  verify(providerOrderId: string, proof: Record<string, string>): Promise<{ paymentId: string } | { failed: string } | null>;
  /** Checks a webhook's signature and reads it. Throws on a bad signature. */
  webhook?(raw: Buffer, headers: Record<string, string | string[] | undefined>): GatewayEvent;

  /** Starts saving a card or UPI mandate for automatic renewals. */
  setup?(input: SetupInput): Promise<{ setupId: string; customerId?: string; checkout: CheckoutPayload }>;
  /**
   * After the customer approved the setup: the saved method, a failure, or null when not finished yet.
   * trusted: the proof came from a signed webhook, so there is no Checkout signature to check.
   */
  confirmSetup?(setupId: string, proof: Record<string, string>, trusted?: boolean): Promise<SavedMethod | { failed: string } | null>;
  /** Charges a saved method without the customer present. */
  charge?(input: ChargeInput): Promise<ChargeResult>;
  /** Cancels the mandate or detaches the card. */
  revoke?(customerId: string, methodId: string, kind: MethodKind): Promise<void>;
}

export class GatewayError extends Error {}
