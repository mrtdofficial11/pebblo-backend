import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";

let draining = false;
/** Called on shutdown: readiness fails from now on so no new traffic arrives. */
export const markDraining = () => {
  draining = true;
};

export async function healthRoutes(app: FastifyInstance) {
  /** Liveness: the process is up. */
  app.get("/health", async () => ({ status: "ok" }));

  /** Readiness: the database answers. */
  app.get("/health/ready", async (_req, reply) => {
    if (draining) return reply.status(503).send({ status: "draining" });
    try {
      await app.ctx.db.execute(sql`select 1`);
      return { status: "ok", database: "ok" };
    } catch {
      return reply.status(503).send({ status: "unavailable", database: "down" });
    }
  });
}
