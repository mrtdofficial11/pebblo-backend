import { SUSPENDED } from "./messages.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { loginEvents, recoveryCodes, sessions, users } from "../../db/schema/index.ts";
import { secretBox, signer } from "../../lib/crypto.ts";
import { badRequest, tooMany, unauthorized, forbidden } from "../../lib/errors.ts";
import { newId, safeEqual, sha256 } from "../../lib/ids.ts";
import { checkPassword } from "../../lib/password.ts";
import { matchTotp, newTotpSecret, otpauthUrl } from "../../lib/totp.ts";
import { randomBytes } from "node:crypto";
import type { AppContext, UserRow } from "../../plugins/context.ts";
import { emails } from "../email/templates.ts";
import { acceptInvites } from "../workspaces/bootstrap.ts";
import { createSession, type ClientMeta } from "./service.ts";

const RECOVERY_COUNT = 10;
const CHALLENGE_MS = 5 * 60_000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;

const box = (ctx: AppContext) => secretBox(ctx.env.ENCRYPTION_KEY);
const challenges = (ctx: AppContext) => signer(ctx.env.ENCRYPTION_KEY, "two-factor-login");
/** Ties a challenge to the current password, so changing it voids challenges already handed out. */
const passwordMark = (u: UserRow) => sha256(u.passwordHash ?? "none").slice(0, 16);

/** "k7m2p-x9q4r": 50 random bits, easy to type, no look-alike letters. */
function recoveryCode() {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(10);
  const s = [...bytes].map((b) => abc[b % abc.length]).join("");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
const normalizeRecovery = (code: string) => code.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
const hashRecovery = (code: string) => sha256(`recovery:${normalizeRecovery(code)}`);

export async function status(ctx: AppContext, user: UserRow) {
  const [left] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, user.id), isNull(recoveryCodes.usedAt)));
  return { enabled: !!user.totpEnabledAt, enabledAt: user.totpEnabledAt?.toISOString() ?? null, recoveryCodesLeft: user.totpEnabledAt ? (left?.n ?? 0) : 0 };
}

/** Step 1: a new secret for the QR code. Needs the password, so a borrowed session cannot lock the owner out. */
export async function startSetup(ctx: AppContext, user: UserRow, password: string) {
  if (user.totpEnabledAt) throw badRequest("Two-factor sign-in is already on.");
  if (!(await checkPassword(user.passwordHash, password))) throw badRequest("That password is not right.");
  const secret = newTotpSecret();
  await ctx.db.update(users).set({ totpPending: box(ctx).seal(secret), updatedAt: new Date() }).where(eq(users.id, user.id));
  return { secret, otpauthUrl: otpauthUrl(secret, user.email, "Pebblo") };
}

async function newRecoveryCodes(ctx: AppContext, userId: string) {
  const codes = Array.from({ length: RECOVERY_COUNT }, recoveryCode);
  await ctx.db.transaction(async (tx) => {
    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
    await tx.insert(recoveryCodes).values(codes.map((c) => ({ id: newId("rc"), userId, codeHash: hashRecovery(c) })));
  });
  return codes;
}

const securityLink = (ctx: AppContext) => `${ctx.env.APP_ORIGIN[0]}/app/settings?tab=security`;
const notify = (ctx: AppContext, user: UserRow, what: "on" | "off" | "recovery_used" | "codes_renewed", meta: ClientMeta, left?: number) =>
  ctx.mailer.send({ to: user.email, tag: "security", ...emails.securityChange({ name: user.name, what, device: meta.device, link: securityLink(ctx), ...(left !== undefined ? { left } : {}) }) });

/** Step 2: the first code proves the app is set up. Other devices are signed out. Returns the recovery codes (shown once). */
export async function enable(ctx: AppContext, user: UserRow, code: string, currentSessionId: string, meta: ClientMeta) {
  if (user.totpEnabledAt) throw badRequest("Two-factor sign-in is already on.");
  if (!user.totpPending) throw badRequest("Start the set-up again.");
  const secret = box(ctx).open(user.totpPending);
  const step = matchTotp(secret, code);
  if (step === null) throw badRequest("That code did not match. Check the time on your phone and try the newest code.");
  await ctx.db
    .update(users)
    .set({ totpSecret: user.totpPending, totpPending: null, totpEnabledAt: new Date(), totpLastStep: step, totpFailures: 0, totpLockedUntil: null, updatedAt: new Date() })
    .where(eq(users.id, user.id));
  await ctx.db.delete(sessions).where(and(eq(sessions.userId, user.id), sql`${sessions.id} <> ${currentSessionId}`));
  const codes = await newRecoveryCodes(ctx, user.id);
  await notify(ctx, user, "on", meta);
  return { recoveryCodes: codes };
}

/**
 * Checks an authenticator code or an unused recovery code for a user who has two-factor on.
 * Returns how it matched, or null. Accepted authenticator steps are remembered so a code works once.
 */
async function checkSecondFactor(ctx: AppContext, user: UserRow, code: string): Promise<"app" | "recovery" | null> {
  if (!user.totpSecret) return null;
  const trimmed = code.trim();
  if (/^\d{6}$/.test(trimmed)) {
    const step = matchTotp(box(ctx).open(user.totpSecret), trimmed, Date.now(), user.totpLastStep ?? -1);
    if (step === null) return null;
    // Only one request can move the step forward, so two uses of the same code cannot both win.
    const moved = await ctx.db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), sql`coalesce(${users.totpLastStep}, -1) < ${step}`))
      .returning({ id: users.id });
    return moved.length ? "app" : null;
  }
  const used = await ctx.db
    .update(recoveryCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(recoveryCodes.userId, user.id), eq(recoveryCodes.codeHash, hashRecovery(trimmed)), isNull(recoveryCodes.usedAt)))
    .returning({ id: recoveryCodes.id });
  return used.length ? "recovery" : null;
}

/** Turning it off, or making new recovery codes, needs a current code (or a recovery code). */
async function requireCode(ctx: AppContext, user: UserRow, code: string) {
  if (!user.totpEnabledAt) throw badRequest("Two-factor sign-in is not on.");
  const how = await checkSecondFactor(ctx, user, code);
  if (!how) throw badRequest("That code did not match. Use the newest code from your app, or a recovery code.");
}

export async function disable(ctx: AppContext, user: UserRow, code: string, meta: ClientMeta) {
  await requireCode(ctx, user, code);
  await ctx.db.update(users).set({ totpSecret: null, totpPending: null, totpEnabledAt: null, totpLastStep: null, totpFailures: 0, totpLockedUntil: null, updatedAt: new Date() }).where(eq(users.id, user.id));
  await ctx.db.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));
  await notify(ctx, user, "off", meta);
}

export async function renewRecoveryCodes(ctx: AppContext, user: UserRow, code: string, meta: ClientMeta) {
  await requireCode(ctx, user, code);
  const codes = await newRecoveryCodes(ctx, user.id);
  await notify(ctx, user, "codes_renewed", meta);
  return { recoveryCodes: codes };
}

/** After a correct password: a short-lived signed ticket that the code step exchanges for a session. */
export function issueChallenge(ctx: AppContext, user: UserRow) {
  return challenges(ctx).sign(JSON.stringify({ u: user.id, p: passwordMark(user), e: Date.now() + CHALLENGE_MS }));
}

/** The second sign-in step. Five wrong codes lock this step for 15 minutes (the password alone never signs in). */
export async function completeLogin(ctx: AppContext, challenge: string, code: string, meta: ClientMeta) {
  const raw = challenges(ctx).verify(challenge);
  const data = raw ? (JSON.parse(raw) as { u: string; p: string; e: number }) : null;
  if (!data || data.e < Date.now()) throw unauthorized("The sign-in took too long. Enter your password again.");
  const [user] = await ctx.db.select().from(users).where(eq(users.id, data.u)).limit(1);
  if (!user || !user.totpEnabledAt || !safeEqual(data.p, passwordMark(user))) throw unauthorized("Enter your password again.");
  if (user.suspendedAt) throw forbidden(SUSPENDED);
  if (user.totpLockedUntil && user.totpLockedUntil > new Date()) throw tooMany("Too many wrong codes. Wait 15 minutes, or use a recovery code then.");

  const how = await checkSecondFactor(ctx, user, code);
  if (!how) {
    const fails = user.totpFailures + 1;
    await ctx.db
      .update(users)
      .set(fails >= MAX_FAILS ? { totpFailures: 0, totpLockedUntil: new Date(Date.now() + LOCK_MS) } : { totpFailures: fails })
      .where(eq(users.id, user.id));
    await ctx.db.insert(loginEvents).values({ id: newId("log"), userId: user.id, device: meta.device, ip: meta.ip, result: "failed" });
    throw unauthorized("That code did not match. Use the newest code from your app, or a recovery code.");
  }
  await ctx.db.update(users).set({ totpFailures: 0, totpLockedUntil: null }).where(eq(users.id, user.id));
  await ctx.db.insert(loginEvents).values({ id: newId("log"), userId: user.id, device: meta.device, ip: meta.ip, result: "success" });
  await ctx.db.transaction((tx) => acceptInvites(tx, user));
  if (how === "recovery") {
    const left = await status(ctx, user);
    await notify(ctx, user, "recovery_used", meta, left.recoveryCodesLeft);
  }
  const session = await createSession(ctx, user.id, meta);
  return { user, session };
}
