import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PLAN_IDS, creditPacks, extraAiFix, plans } from "../../config/plans.ts";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import * as billing from "./service.ts";
import * as autopay from "../payments/autopay.ts";
import { GST_STATE_NAMES, stateCodeOf } from "../../config/gst-states.ts";
import { loadInvoicePdf } from "./invoice-pdf.ts";
import { AppError } from "../../lib/errors.ts";

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const pct = z.number().int().min(1).max(100).nullable();

const changeBody = z.object({ plan: z.enum(PLAN_IDS), cycle: z.enum(["monthly", "annual"]), currency: z.enum(["INR", "USD"]) });
const cancelBody = z.object({ reason: z.string().trim().min(1).max(100), detail: z.string().trim().max(2000).optional() });
const addOnBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ai_fixes"), quantity: z.number().int().min(1).max(50), currency: z.enum(["INR", "USD"]) }),
  z.object({ kind: z.literal("credits"), packId: z.string(), currency: z.enum(["INR", "USD"]) }),
]);
const spendBody = z.object({ monthlyCap: z.number().int().min(1).max(1_000_000).nullable(), alertAt: pct, confirmFrom: z.number().int().min(1).max(100).nullable() });
const needsAddress = (d: { company?: string; gstin?: string; country: string }) => !!d.company || !!d.gstin || d.country !== "India";
const detailsBody = z.object({
  name: z.string().trim().min(2).max(120),
  company: z.string().trim().max(120).optional(),
  gstin: z.string().trim().toUpperCase().refine((v) => !v || GSTIN_RE.test(v), "GSTIN is 15 characters, like 27ABCDE1234F1Z5.").optional(),
  address: z.string().trim().max(300).optional(),
  city: z.string().trim().max(100).optional(),
  postalCode: z.string().trim().max(12).optional(),
  state: z.string().trim().max(60).optional(),
  country: z.string().trim().min(2).max(60),
})
  // Businesses (company or GSTIN) and buyers outside India need a full address on the invoice; individuals in India only their state.
  .refine((d) => !needsAddress(d) || (d.address ?? "").length >= 5, { message: "Enter a street address.", path: ["address"] })
  .refine((d) => !needsAddress(d) || (d.city ?? "").length >= 2, { message: "Enter a city.", path: ["city"] })
  .refine((d) => !needsAddress(d) || (d.postalCode ?? "").length >= 4, { message: "Enter a postal code.", path: ["postalCode"] })
  .refine((d) => d.country !== "India" || !!d.state, { message: "Choose your state.", path: ["state"] })
  .refine((d) => !d.state || d.country !== "India" || GST_STATE_NAMES.includes(d.state), { message: "Choose a state from the list.", path: ["state"] })
  .refine((d) => !d.gstin || !d.state || stateCodeOf(d.state) === d.gstin.slice(0, 2), { message: "The GSTIN is registered in a different state.", path: ["gstin"] });

export async function billingRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.ctx;
  const owner = { preHandler: requireRole("owner") };

  /** Public price list, so the pricing page and the app read the same numbers. */
  r.get("/billing/plans", async () => ({
    plans: Object.entries(plans).map(([id, p]) => ({ id, name: p.name, monthly: p.monthly, limits: p.limits })),
    extraAiFix,
    creditPacks,
  }));

  r.get("/billing/usage", { preHandler: requireAuth }, async (req) => billing.getUsage(db, authOf(req).workspaceId));

  r.get("/billing/subscription", { preHandler: requireAuth }, async (req) => billing.subscriptionDto(await billing.getSubscription(db, authOf(req).workspaceId)));

  r.post("/billing/subscription/change", { ...owner, schema: { body: changeBody } }, async (req) => {
    const { plan, cycle, currency } = req.body;
    return billing.subscriptionDto(await billing.changePlan(db, authOf(req).workspaceId, plan, cycle, currency, { gateways: app.ctx.env.PAYMENTS_PROVIDER === "gateways" }));
  });
  r.post("/billing/subscription/cancel", { ...owner, schema: { body: cancelBody } }, async (req) =>
    billing.subscriptionDto(await billing.setStatus(db, authOf(req).workspaceId, "cancelling", req.body)),
  );
  r.post("/billing/subscription/pause", owner, async (req) => billing.subscriptionDto(await billing.setStatus(db, authOf(req).workspaceId, "paused")));
  r.post("/billing/subscription/resume", owner, async (req) =>
    billing.subscriptionDto(await billing.setStatus(db, authOf(req).workspaceId, "active", undefined, { gateways: app.ctx.env.PAYMENTS_PROVIDER === "gateways" })),
  );

  r.post("/billing/add-ons", { ...owner, schema: { body: addOnBody } }, async (req, reply) => {
    const { currency, ...input } = req.body;
    // With real payments, add-ons are bought through POST /billing/orders.
    if (app.ctx.env.PAYMENTS_PROVIDER === "gateways") throw new AppError(402, "payment_required", "Buy add-ons at checkout.");
    await billing.buyAddOn(db, authOf(req).workspaceId, input, currency);
    return reply.status(204).send();
  });

  r.get("/billing/invoices", { preHandler: requireRole("admin") }, async (req) => billing.listInvoices(db, authOf(req).workspaceId));
  /** The invoice as a PDF (GST tax invoice for INR). Drawn from the stored invoice, so it never changes. */
  r.get("/billing/invoices/:id/pdf", { preHandler: requireRole("admin"), schema: { params: z.object({ id: z.string().min(3).max(60) }) } }, async (req, reply) => {
    const { pdf, fileName } = await loadInvoicePdf(db, app.ctx.env, authOf(req).workspaceId, req.params.id);
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `attachment; filename="${fileName}"`)
      .header("cache-control", "private, no-store")
      .send(pdf);
  });

  r.get("/billing/details", { preHandler: requireRole("admin") }, async (req) => (await billing.getBillingDetails(db, authOf(req).workspaceId)) ?? {});
  r.put("/billing/details", { ...owner, schema: { body: detailsBody } }, async (req) => billing.saveBillingDetails(db, authOf(req).workspaceId, req.body));

  r.get("/billing/spend-controls", { preHandler: requireAuth }, async (req) => billing.getSpendControls(db, authOf(req).workspaceId));
  r.put("/billing/spend-controls", { preHandler: requireRole("admin"), schema: { body: spendBody } }, async (req) => billing.saveSpendControls(db, authOf(req).workspaceId, req.body));

  /**
   * Automatic renewal: the saved card or UPI AutoPay mandate (stored by Razorpay or Stripe; only a
   * label and their ids are kept here) and what it will charge next.
   */
  r.get("/billing/autopay", { preHandler: requireRole("admin") }, async (req) => {
    const ws = authOf(req).workspaceId;
    return autopay.getAutopay(app.ctx, ws, await billing.getSubscription(db, ws));
  });
  r.post("/billing/autopay", { ...owner, config: { rateLimit: { max: 10, timeWindow: "10 minutes" } }, schema: { body: z.object({ kind: z.enum(["card", "upi"]) }) } }, async (req, reply) => {
    const { workspaceId, user } = authOf(req);
    return reply.status(201).send(await autopay.startSetup(app.ctx, workspaceId, user.id, req.body.kind, await billing.getSubscription(db, workspaceId)));
  });
  r.post(
    "/billing/autopay/:id/confirm",
    { ...owner, config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { params: z.object({ id: z.string().min(3).max(60) }), body: z.record(z.string().max(40), z.string().max(300)).optional() } },
    async (req) => autopay.confirmSetup(app.ctx, authOf(req).workspaceId, req.params.id, req.body ?? {}),
  );
  r.delete("/billing/autopay", owner, async (req) => autopay.removeAutopay(app.ctx, authOf(req).workspaceId));
}
