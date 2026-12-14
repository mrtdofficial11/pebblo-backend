import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { users, type NotifyEvent } from "../../db/schema/index.ts";
import { badRequest } from "../../lib/errors.ts";
import { DEFAULT_PREFS } from "../account/service.ts";
import { unsubscribeSigner } from "./dispatch.ts";

const EVENTS = new Set<NotifyEvent>(["scan_finished", "rescan_drop"]);

/**
 * One-click unsubscribe (RFC 8058). Mail providers POST `List-Unsubscribe=One-Click` to the URL in the
 * List-Unsubscribe header; the signed token says which person and which kind of email. No session needed.
 */
export async function emailRoutes(app: FastifyInstance) {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 }, (_req, body, done) => done(null, body));
  const { ctx } = app;
  app.post("/email/unsubscribe", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = (req.query as { token?: string }).token ?? "";
    const data = token.length < 300 ? unsubscribeSigner(ctx).verify(token) : null;
    const [userId, event] = (data ?? "").split(":") as [string, NotifyEvent];
    if (!data || !userId || !EVENTS.has(event)) throw badRequest("This unsubscribe link is not valid.");
    const [u] = await ctx.db.select({ prefs: users.notificationPrefs }).from(users).where(eq(users.id, userId)).limit(1);
    if (u) {
      const prefs = structuredClone(u.prefs ?? DEFAULT_PREFS);
      prefs[event] = { ...(prefs[event] ?? DEFAULT_PREFS[event]), email: false };
      await ctx.db.update(users).set({ notificationPrefs: prefs, updatedAt: new Date() }).where(eq(users.id, userId));
      ctx.log.info({ userId, event }, "unsubscribed from emails");
    }
    return reply.status(200).send({ ok: true });
  });
}
