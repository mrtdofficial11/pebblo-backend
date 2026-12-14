import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireRole } from "../../plugins/auth.ts";
import * as github from "./service.ts";

export async function githubRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;

  /** Only GitHub is real so far; the app keeps its own list for the others. */
  r.get("/integrations", { preHandler: requireRole("viewer") }, async (req) => [github.integrationDto(await github.getConnection(ctx.db, authOf(req).workspaceId))]);

  /** Returns the GitHub sign-in URL; the app then sends the browser there. */
  r.post(
    "/integrations/github/connect",
    { preHandler: requireRole("admin"), schema: { body: z.object({ returnTo: z.string().max(300).optional() }).optional() } },
    async (req) => github.startConnect(ctx, authOf(req).workspaceId, authOf(req).user.id, req.body?.returnTo),
  );

  /** GitHub sends the browser here. It is bound to the person who started it by the one-time state. */
  r.get(
    "/integrations/github/callback",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, schema: { querystring: z.object({ code: z.string().max(200).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() }) } },
    async (req, reply) => reply.redirect(await github.finishConnect(ctx, req.query.code, req.query.state, !!req.query.error)),
  );

  r.delete("/integrations/github", { preHandler: requireRole("admin") }, async (req, reply) => {
    await github.disconnect(ctx, authOf(req).workspaceId);
    return reply.status(204).send();
  });

  r.get("/github/repos", { preHandler: requireRole("editor"), config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) =>
    ctx.github.repos(await github.requireToken(ctx, authOf(req).workspaceId)),
  );
}
