import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { email } from "../auth/schemas.ts";
import { authOf, requireAuth, requireRole } from "../../plugins/auth.ts";
import * as ws from "./service.ts";
import { badRequest } from "../../lib/errors.ts";

const memberParams = z.object({ id: z.string().min(3).max(64) });
const role = z.enum(["admin", "editor", "viewer"]);

export async function workspaceRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const admin = requireRole("admin");

  /** Workspaces the caller belongs to. Send the chosen id back in the x-workspace-id header. */
  r.get("/workspaces", { preHandler: requireAuth }, async (req) => ws.listForUser(ctx, authOf(req).user.id));

  r.get("/workspace", { preHandler: requireAuth }, async (req) => {
    const a = authOf(req);
    const all = await ws.listForUser(ctx, a.user.id);
    return all.find((w) => w.id === a.workspaceId);
  });

  r.patch("/workspace", { preHandler: admin, schema: { body: z.object({ name: z.string().trim().min(2).max(60) }) } }, async (req) =>
    ws.rename(ctx, authOf(req).workspaceId, req.body.name),
  );

  /** Owner only. The body repeats the workspace name, as typed in the confirmation box. */
  r.delete(
    "/workspace",
    { preHandler: requireRole("owner"), schema: { body: z.object({ confirm: z.string().trim().max(80) }) }, config: { rateLimit: { max: 3, timeWindow: "1 minute" } } },
    async (req) => {
      const a = authOf(req);
      const [current] = (await ws.listForUser(ctx, a.user.id)).filter((w) => w.id === a.workspaceId);
      if (!current || req.body.confirm.toLowerCase() !== current.name.trim().toLowerCase()) throw badRequest("Type the workspace name exactly to confirm.");
      return ws.deleteWorkspace(ctx, a.workspaceId, a.user);
    },
  );

  r.get("/workspace/members", { preHandler: requireAuth }, async (req) => ws.members(ctx, authOf(req).workspaceId));

  r.post("/workspace/invites", { preHandler: admin, schema: { body: z.object({ email, role }) }, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req, reply) => {
    const a = authOf(req);
    await ws.invite(ctx, a.workspaceId, a.user, req.body.email, req.body.role);
    return reply.status(201).send(await ws.members(ctx, a.workspaceId));
  });

  r.post("/workspace/invites/:id/resend", { preHandler: admin, schema: { params: memberParams }, config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (req, reply) => {
    const a = authOf(req);
    await ws.resendInvite(ctx, a.workspaceId, req.params.id, a.user.name);
    return reply.status(204).send();
  });

  r.patch("/workspace/members/:id", { preHandler: admin, schema: { params: memberParams, body: z.object({ role }) } }, async (req) => {
    const a = authOf(req);
    await ws.changeRole(ctx, a.workspaceId, req.params.id, req.body.role, a.role);
    return ws.members(ctx, a.workspaceId);
  });

  r.delete("/workspace/members/:id", { preHandler: admin, schema: { params: memberParams } }, async (req, reply) => {
    const a = authOf(req);
    await ws.removeMember(ctx, a.workspaceId, req.params.id, a.role);
    return reply.status(204).send();
  });
}
