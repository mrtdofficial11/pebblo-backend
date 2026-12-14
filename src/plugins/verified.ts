import type { FastifyInstance } from "fastify";
import { AppError } from "../lib/errors.ts";
import { UNVERIFIED } from "../modules/auth/messages.ts";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/**
 * What a signed-in person may change before confirming their email: their own account (profile, password,
 * sign-out, deleting it), the verification itself, notifications and support. Everything else that changes
 * something (builder runs, AI fixes, publishing, invites, payments, imports) waits, so a throwaway address
 * cannot spend AI credits, host pages or send email to strangers.
 */
const OPEN = ["/auth/", "/me/", "/me", "/support/", "/notifications/", "/email/", "/public/", "/webhooks/"];

export function registerVerifiedCheck(app: FastifyInstance, prefix: string) {
  app.addHook("preHandler", async (req) => {
    const a = req.auth;
    if (!a || a.user.emailVerified || SAFE.has(req.method)) return;
    const path = (req.routeOptions?.url ?? req.url.split("?")[0] ?? "").replace(prefix, "");
    if (OPEN.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p))) return;
    throw new AppError(403, "email_unverified", UNVERIFIED);
  });
}
