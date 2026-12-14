import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { authOf, requireAuth } from "../../plugins/auth.ts";
import * as service from "./service.ts";

/** The bell: the caller's notifications in the current workspace, newest first (50 at most). */
export async function notificationRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.ctx;

  r.get("/notifications", { preHandler: requireAuth }, async (req) => {
    const a = authOf(req);
    return service.list(db, a.user.id, a.workspaceId);
  });

  /** `ids` to mark some; leave it out to mark them all. */
  r.post(
    "/notifications/read",
    { preHandler: requireAuth, schema: { body: z.object({ ids: z.array(z.string().max(64)).max(200).optional() }) } },
    async (req, reply) => {
      const a = authOf(req);
      await service.markRead(db, a.user.id, a.workspaceId, req.body.ids);
      return reply.status(204).send();
    },
  );
}
