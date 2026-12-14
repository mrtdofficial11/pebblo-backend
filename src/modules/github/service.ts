import { createHash, randomBytes } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { connections, oauthStates } from "../../db/schema/index.ts";
import { AppError, badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const callbackPath = "/api/v1/integrations/github/callback";

/** Only paths inside the app, so the callback cannot be used to redirect elsewhere. */
export const safeReturnTo = (p?: string) => (p && /^\/[A-Za-z0-9/_\-?=&.%]*$/.test(p) && !p.startsWith("//") ? p : "/app/settings/integrations");

export function integrationDto(c: typeof connections.$inferSelect | undefined) {
  return {
    id: "github" as const,
    name: "GitHub",
    connected: !!c,
    ...(c ? { account: c.accountLogin, ...(c.lastUsedAt ? { lastUsed: c.lastUsedAt.toISOString() } : {}) } : {}),
    scopes: c?.scopes ?? ["repo", "read:user"],
  };
}

export async function getConnection(db: Db, workspaceId: string) {
  const [c] = await db.select().from(connections).where(and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "github"))).limit(1);
  return c;
}

/** The workspace's GitHub token, or undefined when GitHub is not connected. */
export async function tokenFor(ctx: AppContext, workspaceId: string) {
  const c = await getConnection(ctx.db, workspaceId);
  if (!c) return undefined;
  await ctx.db.update(connections).set({ lastUsedAt: new Date() }).where(eq(connections.id, c.id));
  return ctx.box.open(c.tokenEnc);
}

export async function requireToken(ctx: AppContext, workspaceId: string) {
  const t = await tokenFor(ctx, workspaceId);
  if (!t) throw new AppError(400, "github_not_connected", "Connect GitHub first.");
  return t;
}

export async function startConnect(ctx: AppContext, workspaceId: string, userId: string, returnTo?: string) {
  if (!ctx.github.configured) throw new AppError(503, "github_not_configured", "GitHub sign-in is not set up on this server yet. You can still import public repositories by link.");
  const state = randomBytes(24).toString("base64url");
  await ctx.db.delete(oauthStates).where(lt(oauthStates.expiresAt, new Date()));
  await ctx.db.insert(oauthStates).values({ stateHash: hash(state), workspaceId, userId, provider: "github", returnTo: safeReturnTo(returnTo), expiresAt: new Date(Date.now() + 10 * 60_000) });
  return { url: ctx.github.authorizeUrl(state, `${ctx.env.API_PUBLIC_URL}${callbackPath}`) };
}

/** Finishes GitHub sign-in. Returns where to send the browser back to in the app. */
export async function finishConnect(ctx: AppContext, code: string | undefined, state: string | undefined, denied: boolean) {
  const app = ctx.env.APP_ORIGIN[0];
  if (!state) return `${app}/app/settings/integrations?github=failed`;
  const [row] = await ctx.db.delete(oauthStates).where(eq(oauthStates.stateHash, hash(state))).returning();
  if (!row || row.expiresAt < new Date()) return `${app}/app/settings/integrations?github=failed`;
  const back = (result: string) => `${app}${row.returnTo}${row.returnTo.includes("?") ? "&" : "?"}github=${result}`;
  if (denied || !code) return back("cancelled");
  try {
    const { token, scopes } = await ctx.github.exchangeCode(code, `${ctx.env.API_PUBLIC_URL}${callbackPath}`);
    const user = await ctx.github.user(token);
    await ctx.db
      .insert(connections)
      .values({ id: newId("con"), workspaceId: row.workspaceId, provider: "github", accountLogin: user.login, accountId: String(user.id), scopes, tokenEnc: ctx.box.seal(token), connectedBy: row.userId })
      .onConflictDoUpdate({
        target: [connections.workspaceId, connections.provider],
        set: { accountLogin: user.login, accountId: String(user.id), scopes, tokenEnc: ctx.box.seal(token), connectedBy: row.userId, createdAt: new Date() },
      });
    return back("connected");
  } catch (e) {
    ctx.log.warn({ err: e }, "GitHub connect failed");
    return back("failed");
  }
}

export async function disconnect(ctx: AppContext, workspaceId: string) {
  const [c] = await ctx.db.delete(connections).where(and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "github"))).returning();
  if (!c) throw badRequest("GitHub is not connected.");
  if (ctx.github.configured) await ctx.github.revoke(ctx.box.open(c.tokenEnc));
}
