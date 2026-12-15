import type { FastifyInstance } from "fastify";
import { forbidden } from "../lib/errors.ts";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cookie sessions need CSRF protection. Together with SameSite=Lax cookies and JSON-only bodies,
 * this rejects state-changing requests whose Origin is not one of our app origins.
 */
export function registerOriginCheck(app: FastifyInstance) {
  const allowed = new Set([...app.ctx.env.APP_ORIGIN, ...app.ctx.env.ADMIN_ORIGIN]);
  app.addHook("onRequest", async (req) => {
    if (SAFE.has(req.method)) return;
    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) throw forbidden("Requests from this site are not allowed.");
    if (!origin && req.headers["sec-fetch-site"] === "cross-site") throw forbidden("Requests from this site are not allowed.");
  });
}
