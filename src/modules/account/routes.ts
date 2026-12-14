import type { FastifyInstance, FastifyRequest } from "fastify";
import { describeDevice } from "../../lib/device.ts";
import * as twoFactor from "../auth/two-factor.ts";
import { exportData } from "./export.ts";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { email, name, password } from "../auth/schemas.ts";
import { authOf, clearSessionCookie, requireAuth } from "../../plugins/auth.ts";
import * as account from "./service.ts";

const channels = z.object({ inApp: z.boolean(), email: z.boolean(), whatsapp: z.boolean(), slack: z.boolean() });
const prefsBody = z.object({ scan_finished: channels, rescan_drop: channels, fix_pr: channels, credits_low: channels, product_news: channels });
const profileBody = z.object({
  name,
  email,
  /** Needed only when the email changes. */
  password: z.string().max(200).optional(),
  language: z.enum(["en", "hi"]),
  currency: z.enum(["INR", "USD"]),
  timeZone: z.string().refine((tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Choose a valid time zone."),
});

export async function accountRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const auth = { preHandler: requireAuth };

  r.get("/me/profile", auth, async (req) => account.profileDto(authOf(req).user));
  r.put("/me/profile", { ...auth, schema: { body: profileBody } }, async (req) => account.saveProfile(ctx, authOf(req).user, req.body));

  r.post("/me/password", { ...auth, schema: { body: z.object({ current: z.string().min(1).max(200), next: password }) }, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const a = authOf(req);
    await account.changePassword(ctx, a.user, a.session.id, req.body.current, req.body.next);
    return reply.status(204).send();
  });

  r.get("/me/sessions", auth, async (req) => {
    const a = authOf(req);
    return account.listSessions(ctx, a.user.id, a.session.id);
  });
  r.delete("/me/sessions/:id", { ...auth, schema: { params: z.object({ id: z.string().max(64) }) } }, async (req, reply) => {
    const a = authOf(req);
    await account.signOutSession(ctx, a.user.id, req.params.id, a.session.id);
    return reply.status(204).send();
  });

  r.get("/me/logins", auth, async (req) => account.listLogins(ctx, authOf(req).user.id));

  r.get("/me/notification-prefs", auth, async (req) => authOf(req).user.notificationPrefs ?? account.DEFAULT_PREFS);
  r.put("/me/notification-prefs", { ...auth, schema: { body: prefsBody } }, async (req) => account.savePrefs(ctx, authOf(req).user.id, req.body));

  r.delete("/me", { ...auth, config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (req, reply) => {
    await account.deleteAccount(ctx, authOf(req).user);
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  // Two-factor sign-in (authenticator app + one-time recovery codes)
  const meta = (req: FastifyRequest) => ({ device: describeDevice(req.headers["user-agent"]), ip: req.ip });
  const codeOnly = z.object({ code: z.string().trim().min(6).max(20) });
  const tight = { rateLimit: { max: 5, timeWindow: "1 minute" } };
  r.get("/me/two-factor", auth, async (req) => twoFactor.status(ctx, authOf(req).user));
  r.post("/me/two-factor/setup", { ...auth, config: tight, schema: { body: z.object({ password: z.string().min(1).max(200) }) } }, async (req) =>
    twoFactor.startSetup(ctx, authOf(req).user, req.body.password),
  );
  r.post("/me/two-factor/enable", { ...auth, config: tight, schema: { body: z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.") }) } }, async (req) => {
    const a = authOf(req);
    return twoFactor.enable(ctx, a.user, req.body.code, a.session.id, meta(req));
  });
  r.post("/me/two-factor/disable", { ...auth, config: tight, schema: { body: codeOnly } }, async (req, reply) => {
    await twoFactor.disable(ctx, authOf(req).user, req.body.code, meta(req));
    return reply.status(204).send();
  });
  r.post("/me/two-factor/recovery-codes", { ...auth, config: tight, schema: { body: codeOnly } }, async (req) =>
    twoFactor.renewRecoveryCodes(ctx, authOf(req).user, req.body.code, meta(req)),
  );

  /** A ZIP of the person's data and the current workspace's (billing only for owners and admins). */
  r.get("/me/export", { ...auth, config: { rateLimit: { max: 3, timeWindow: "10 minutes" } } }, async (req, reply) => {
    const a = authOf(req);
    const { zip, fileName } = await exportData(ctx, a.user, a.workspaceId, a.role);
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", `attachment; filename="${fileName}"`)
      .header("cache-control", "private, no-store")
      .send(zip);
  });

  r.get("/me/appearance", auth, async (req) => authOf(req).user.appearance ?? account.DEFAULT_APPEARANCE);
  r.put("/me/appearance", { ...auth, schema: { body: z.object({ density: z.enum(["comfortable", "compact"]), reducedMotion: z.boolean() }) } }, async (req) =>
    account.saveAppearance(ctx, authOf(req).user.id, req.body),
  );
}
