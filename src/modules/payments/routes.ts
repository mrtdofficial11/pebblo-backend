import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PLAN_IDS } from "../../config/plans.ts";
import { authOf, requireRole } from "../../plugins/auth.ts";
import * as payments from "./service.ts";

const currency = z.enum(["INR", "USD"]);
const orderBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan"), plan: z.enum(PLAN_IDS).exclude(["free"]), cycle: z.enum(["monthly", "annual"]), currency }),
  z.object({ kind: z.literal("renewal") }),
  z.object({ kind: z.literal("ai_fixes"), quantity: z.number().int().min(1).max(50), currency }),
  z.object({ kind: z.literal("credits"), packId: z.string().max(40), currency }),
]);
const idParams = z.object({ id: z.string().min(3).max(60) });
/** Razorpay Checkout's success fields, or the mock form's; Stripe needs nothing (the server asks Stripe). */
const proofBody = z.record(z.string().max(40), z.string().max(300)).optional();

export async function paymentRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const owner = { preHandler: requireRole("owner") };

  r.post("/billing/orders", { ...owner, config: { rateLimit: { max: 20, timeWindow: "1 minute" } }, schema: { body: orderBody } }, async (req, reply) =>
    reply.status(201).send(await payments.createOrder(ctx, authOf(req).workspaceId, authOf(req).user.id, req.body)),
  );
  r.get("/billing/orders/:id", { ...owner, schema: { params: idParams } }, async (req) => payments.getOrder(ctx, authOf(req).workspaceId, req.params.id));
  r.post("/billing/orders/:id/confirm", { ...owner, config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { params: idParams, body: proofBody } }, async (req) =>
    payments.confirm(ctx, authOf(req).workspaceId, req.params.id, req.body ?? {}),
  );
}

/**
 * Gateway webhooks. They need the exact bytes that were signed, so this plugin reads JSON bodies as raw
 * buffers. No session: the signature is the authentication.
 */
export async function webhookRoutes(app: FastifyInstance) {
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 1_048_576 }, (_req, body, done) => done(null, body));
  const { ctx } = app;
  for (const provider of ["razorpay", "stripe"] as const) {
    app.post(`/webhooks/${provider}`, { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } }, async (req, reply) => {
      await payments.webhook(ctx, provider, req.body as Buffer, req.headers);
      return reply.status(200).send({ ok: true });
    });
  }
}
