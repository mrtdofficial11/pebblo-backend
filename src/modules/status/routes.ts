import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { STATUS_COMPONENTS } from "../../db/schema/index.ts";
import { authOf, requireAuth } from "../../plugins/auth.ts";
import { forbidden } from "../../lib/errors.ts";
import { isStaff } from "../auth/dto.ts";
import { audit } from "../admin/service.ts";
import * as status from "./service.ts";

const impact = z.enum(["minor", "major", "critical"]);
const components = z.array(z.enum(STATUS_COMPONENTS)).min(1, "Pick at least one affected part.").max(STATUS_COMPONENTS.length);
const message = z.string().trim().min(1, "Write what people should know.").max(5000);
const idParams = z.object({ id: z.string().min(3).max(64) });

export async function statusRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const ctx = app.ctx;

  // The public page reads this. Computed at most every 30 seconds per server, however busy it gets.
  let cached: { at: number; body: Promise<Awaited<ReturnType<typeof status.publicStatus>>> } | null = null;
  const invalidate = () => void (cached = null);
  r.get("/status", async (_req, reply) => {
    if (!cached || Date.now() - cached.at > 30_000) {
      const body = status.publicStatus(ctx);
      cached = { at: Date.now(), body };
      body.catch(invalidate);
    }
    return reply.header("cache-control", "public, max-age=0, s-maxage=30").send(await cached.body);
  });

  const staff = async (req: FastifyRequest) => {
    await requireAuth(req);
    if (!isStaff(authOf(req).user, ctx.env.STAFF_EMAILS)) throw forbidden("Only Pebblo staff can post on the status page.");
  };

  r.post(
    "/status/incidents",
    {
      preHandler: staff,
      schema: {
        body: z.object({
          title: z.string().trim().min(3, "Give it a short title.").max(140),
          impact,
          status: z.enum(["investigating", "identified", "monitoring"]),
          components,
          message,
        }),
      },
    },
    async (req, reply) => {
      const id = await status.createIncident(ctx, authOf(req).user.id, req.body);
      await audit(ctx, { user: authOf(req).user, ip: req.ip }, "incident.create", "incident", id, { title: req.body.title, impact: req.body.impact, components: req.body.components });
      invalidate();
      return reply.status(201).send({ id });
    },
  );

  r.post(
    "/status/incidents/:id/updates",
    {
      preHandler: staff,
      schema: {
        params: idParams,
        body: z.object({ status: z.enum(["investigating", "identified", "monitoring", "resolved"]), message, impact: impact.optional(), components: components.optional() }),
      },
    },
    async (req, reply) => {
      await status.addUpdate(ctx, req.params.id, req.body);
      await audit(ctx, { user: authOf(req).user, ip: req.ip }, req.body.status === "resolved" ? "incident.resolve" : "incident.update", "incident", req.params.id, { status: req.body.status });
      invalidate();
      return reply.status(201).send({ ok: true });
    },
  );

  // For mistakes (a test post, the wrong page): real incidents should be resolved, not deleted.
  r.delete("/status/incidents/:id", { preHandler: staff, schema: { params: idParams } }, async (req, reply) => {
    await status.deleteIncident(ctx, req.params.id);
    await audit(ctx, { user: authOf(req).user, ip: req.ip }, "incident.delete", "incident", req.params.id);
    invalidate();
    return reply.status(204).send();
  });
}
