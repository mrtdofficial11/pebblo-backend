import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { users } from "./users.ts";
import { workspaces } from "./workspaces.ts";

const ws = () => text().primaryKey().references(() => workspaces.id, { onDelete: "cascade" });
const ts = () => timestamp({ withTimezone: true });

/** One subscription per workspace. Every workspace starts on Free. */
export const subscriptions = pgTable("subscriptions", {
  workspaceId: ws(),
  plan: text({ enum: ["free", "starter", "pro", "agency"] }).notNull().default("free"),
  cycle: text({ enum: ["monthly", "annual"] }).notNull().default("monthly"),
  currency: text({ enum: ["INR", "USD"] }).notNull().default("INR"),
  /** past_due: the period ended and the renewal is not paid yet; features stay on until graceUntil. */
  status: text({ enum: ["active", "cancelling", "paused", "past_due"] }).notNull().default("active"),
  /**
   * "gateway" when the plan was paid through Razorpay or Stripe, or a saved method pays its renewals:
   * each renewal must then be paid too. "mock": development payments, renewing for free.
   */
  paidVia: text({ enum: ["mock", "gateway"] }),
  graceUntil: timestamp({ withTimezone: true }),
  cancelReason: text(),
  cancelDetail: text(),
  /** A downgrade waiting for the end of the period (renewsAt); cleared by any other plan change. */
  pendingPlan: text({ enum: ["free", "starter", "pro", "agency"] }),
  pendingCycle: text({ enum: ["monthly", "annual"] }),
  /**
   * A pause (status "paused") starts when the paid period ends: the workspace then runs on Free limits, keeping
   * everything, and resumePlan/resumeCycle remember the plan to come back to. Until pausedUntil (3 months after
   * the pause started); after that it simply stays on Free.
   */
  resumePlan: text({ enum: ["free", "starter", "pro", "agency"] }),
  resumeCycle: text({ enum: ["monthly", "annual"] }),
  pausedUntil: timestamp({ withTimezone: true }),
  /** The renewsAt an automatic renewal already paid for (charged ahead of the date); the period then rolls on as active. */
  renewalPaidFor: ts(),
  /** Start of the current usage period; counters reset when renewsAt passes. */
  periodStart: ts().notNull().defaultNow(),
  renewsAt: ts().notNull(),
  updatedAt: ts().notNull().defaultNow(),
});

/** Usage counters for the current period, plus add-ons bought (which never expire). */
export const usage = pgTable("usage", {
  workspaceId: ws(),
  creditsUsed: integer().notNull().default(0),
  scansUsed: integer().notNull().default(0),
  aiFixesUsed: integer().notNull().default(0),
  /** Purchased on top of the plan; kept across periods and plan changes. */
  bonusCredits: integer().notNull().default(0),
  bonusAiFixes: integer().notNull().default(0),
  updatedAt: ts().notNull().defaultNow(),
});

export const spendControls = pgTable("spend_controls", {
  workspaceId: ws(),
  monthlyCap: integer(),
  alertAt: integer(),
  confirmFrom: integer(),
  updatedAt: ts().notNull().defaultNow(),
});

export const billingDetails = pgTable("billing_details", {
  workspaceId: ws(),
  name: text().notNull(),
  company: text(),
  gstin: text(),
  /** Needed for businesses (a GST invoice in their name) and buyers outside India; optional for individuals in India. */
  address: text(),
  city: text(),
  postalCode: text(),
  /** Indian state (a name from config/gst-states.ts): the place of supply on invoices. */
  state: text(),
  country: text().notNull(),
  updatedAt: ts().notNull().defaultNow(),
});

export const invoices = pgTable("invoices", {
  id: text().primaryKey(),
  /**
   * Null once the workspace is deleted: tax invoices are kept for the period GST law requires
   * (about 8 years), with who was billed in `billedTo`.
   */
  workspaceId: text().references(() => workspaces.id, { onDelete: "set null" }),
  number: text().notNull().unique(),
  item: text().notNull(),
  /** Whole rupees or dollars, matching what the app shows. */
  amount: integer().notNull(),
  currency: text({ enum: ["INR", "USD"] }).notNull(),
  status: text({ enum: ["paid", "failed", "refunded"] }).notNull(),
  /** Tax and total, in whole rupees or dollars. `amount` is before tax. */
  tax: integer().notNull().default(0),
  total: integer(),
  orderId: text(),
  paymentId: text(),
  /** The billing details at the time of the invoice (name, company, GSTIN, address). */
  billedTo: jsonb().$type<Record<string, string>>(),
  createdAt: ts().notNull().defaultNow(),
});

/**
 * Invoice numbers run without gaps per series (one series per Indian financial year, e.g. SR/2026-27).
 * The counter row is locked by the update inside the paying transaction, so numbers never repeat or skip.
 */
export const invoiceSeries = pgTable("invoice_series", {
  series: text().primaryKey(),
  last: integer().notNull(),
});

export type OrderPurchase =
  | { kind: "plan"; plan: "starter" | "pro" | "agency"; cycle: "monthly" | "annual" }
  /** periodEnd: set on automatic renewals charged before the period ends (the renewsAt they pay for). */
  | { kind: "renewal"; plan: "starter" | "pro" | "agency"; cycle: "monthly" | "annual"; periodEnd?: string }
  | { kind: "ai_fixes"; quantity: number }
  | { kind: "credits"; packId: string; credits: number };

/** A checkout. Priced by the server; fulfilled once, by whichever of confirm or webhook arrives first. */
export const orders = pgTable(
  "orders",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "set null" }),
    purchase: jsonb().$type<OrderPurchase>().notNull(),
    item: text().notNull(),
    currency: text({ enum: ["INR", "USD"] }).notNull(),
    amount: integer().notNull(),
    tax: integer().notNull(),
    total: integer().notNull(),
    provider: text({ enum: ["razorpay", "stripe", "mock"] }).notNull(),
    providerOrderId: text(),
    providerPaymentId: text(),
    status: text({ enum: ["created", "paid", "failed", "expired"] }).notNull().default("created"),
    failureReason: text(),
    invoiceId: text(),
    /** Charged by the server to a saved payment method (automatic renewal), not paid at checkout. */
    auto: boolean().notNull().default(false),
    createdAt: ts().notNull().defaultNow(),
    paidAt: ts(),
  },
  (t) => [uniqueIndex("orders_provider_order_idx").on(t.provider, t.providerOrderId), index("orders_workspace_idx").on(t.workspaceId, t.createdAt)],
);

/**
 * A saved card or UPI AutoPay mandate that renewals are charged to. At most one is active per workspace;
 * a newer one replaces it once confirmed.
 * pending: the customer approved it, the gateway has not confirmed it yet (UPI mandates, some cards).
 */
export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: text().primaryKey(),
    workspaceId: text().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text({ enum: ["razorpay", "stripe", "mock"] }).notNull(),
    kind: text({ enum: ["card", "upi"] }).notNull(),
    currency: text({ enum: ["INR", "USD"] }).notNull(),
    status: text({ enum: ["setting_up", "pending", "active", "failed", "removed"] }).notNull().default("setting_up"),
    /** The Razorpay order or Stripe Checkout session that set it up. */
    setupId: text(),
    customerId: text(),
    /** Razorpay token id or Stripe PaymentMethod id. */
    methodId: text(),
    /** What people see, e.g. "Visa •••• 4242" or "UPI AutoPay (asha@okhdfc)". */
    label: text(),
    /** Razorpay needs both on every recurring charge; taken from the setup payment. */
    email: text(),
    contact: text(),
    failureReason: text(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: ts().notNull().defaultNow(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [index("payment_methods_workspace_idx").on(t.workspaceId, t.status), uniqueIndex("payment_methods_setup_idx").on(t.provider, t.setupId)],
);
