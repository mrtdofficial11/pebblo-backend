import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { contact, joinWaitlist } from "./service.ts";
import { quickCheck } from "./quick-check.ts";

/**
 * Forms on the marketing site. No sign-in. Each has a hidden "website" field that people never see:
 * bots fill it in, and those requests are answered as if they worked but nothing is saved.
 */
export async function publicRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const honeypot = z.string().max(200).optional();

  r.post(
    "/public/contact",
    {
      config: { rateLimit: { max: 3, timeWindow: "10 minutes" } },
      schema: {
        body: z.object({
          name: z.string().trim().min(2, "Enter your name.").max(120),
          email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
          message: z.string().trim().min(10, "Tell us a little more.").max(5000),
          page: z.string().max(300).optional(),
          website: honeypot,
        }),
      },
    },
    async (req, reply) => {
      const { website, ...input } = req.body;
      if (website) return reply.status(201).send({ ticketId: "SR-RECEIVED" });
      return reply.status(201).send(await contact(ctx, input));
    },
  );

  r.post(
    "/public/waitlist",
    {
      config: { rateLimit: { max: 5, timeWindow: "10 minutes" } },
      schema: { body: z.object({ email: z.string().trim().email("Enter a valid email address.").max(254), source: z.string().trim().max(40).default("site"), website: honeypot }) },
    },
    async (req) => (req.body.website ? { ok: true as const } : joinWaitlist(ctx, req.body.email, req.body.source)),
  );

  /** The free outside-in check of a live site. Slow (several requests to the site), so tightly limited. */
  r.post(
    "/public/quick-check",
    { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } }, schema: { body: z.object({ url: z.string().trim().min(3).max(300) }) } },
    async (req) => quickCheck(ctx, req.body.url),
  );
}
