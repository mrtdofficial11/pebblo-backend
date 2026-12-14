import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { describeDevice } from "../../lib/device.ts";
import { authOf, clearSessionCookie, requireAuth, setSessionCookie } from "../../plugins/auth.ts";
import { firstWorkspaceId } from "../workspaces/bootstrap.ts";
import { userDto } from "./dto.ts";
import { codeBody, forgotBody, loginBody, onboardingBody, resetBody, signupBody } from "./schemas.ts";
import * as auth from "./service.ts";
import * as twoFactor from "./two-factor.ts";
import { z } from "zod";

const meta = (req: FastifyRequest) => ({ device: describeDevice(req.headers["user-agent"]), ip: req.ip });
/** Tight limits on endpoints that guess passwords or send email. */
const limit = (max: number) => ({ rateLimit: { max, timeWindow: "1 minute" } });

export async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;

  r.post("/auth/signup", { schema: { body: signupBody }, config: limit(5) }, async (req, reply) => {
    const { user, session } = await auth.signup(ctx, req.body, meta(req));
    setSessionCookie(app, reply, session.token, session.expiresAt);
    const workspaceId = await firstWorkspaceId(ctx.db, user.id);
    return reply.status(201).send({ user: await userDto(ctx.db, user, workspaceId, ctx.env.STAFF_EMAILS) });
  });

  /** Either signs in ({user}) or, with two-factor on, asks for a code ({twoFactor: {challenge}}) and sets no cookie. */
  r.post("/auth/login", { schema: { body: loginBody }, config: limit(10) }, async (req, reply) => {
    const result = await auth.login(ctx, req.body, meta(req));
    if ("twoFactor" in result) return { twoFactor: { challenge: result.twoFactor } };
    const { user, session } = result;
    setSessionCookie(app, reply, session.token, session.expiresAt);
    const workspaceId = await firstWorkspaceId(ctx.db, user.id);
    return { user: await userDto(ctx.db, user, workspaceId, ctx.env.STAFF_EMAILS) };
  });

  r.post(
    "/auth/login/two-factor",
    { schema: { body: z.object({ challenge: z.string().min(10).max(500), code: z.string().trim().min(6).max(20) }) }, config: limit(10) },
    async (req, reply) => {
      const { user, session } = await twoFactor.completeLogin(ctx, req.body.challenge, req.body.code, meta(req));
      setSessionCookie(app, reply, session.token, session.expiresAt);
      const workspaceId = await firstWorkspaceId(ctx.db, user.id);
      return { user: await userDto(ctx.db, user, workspaceId, ctx.env.STAFF_EMAILS) };
    },
  );

  r.post("/auth/logout", async (req, reply) => {
    if (req.auth) await auth.logout(ctx, req.auth.session.id);
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  r.get("/auth/me", { preHandler: requireAuth }, async (req) => {
    const a = authOf(req);
    return { user: await userDto(ctx.db, a.user, a.workspaceId, ctx.env.STAFF_EMAILS) };
  });

  r.post("/auth/verify-email", { preHandler: requireAuth, schema: { body: codeBody }, config: limit(10) }, async (req, reply) => {
    await auth.verifyEmail(ctx, authOf(req).user, req.body.code);
    return reply.status(204).send();
  });

  r.post("/auth/resend-verification", { preHandler: requireAuth, config: limit(3) }, async (req, reply) => {
    await auth.resendVerification(ctx, authOf(req).user);
    return reply.status(204).send();
  });

  r.post("/auth/forgot-password", { schema: { body: forgotBody }, config: limit(5) }, async (req, reply) => {
    await auth.requestPasswordReset(ctx, req.body.email);
    return reply.status(204).send();
  });

  r.post("/auth/reset-password", { schema: { body: resetBody }, config: limit(10) }, async (req, reply) => {
    await auth.resetPassword(ctx, req.body.token, req.body.password);
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  r.put("/auth/onboarding", { preHandler: requireAuth, schema: { body: onboardingBody } }, async (req) => {
    const a = authOf(req);
    const user = await auth.saveOnboarding(ctx, a.user, req.body);
    return { user: await userDto(ctx.db, user, a.workspaceId, ctx.env.STAFF_EMAILS) };
  });
}
