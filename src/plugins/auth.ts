import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, gt } from "drizzle-orm";
import { memberships, sessions, users } from "../db/schema/index.ts";
import type { Role } from "../db/schema/workspaces.ts";
import { forbidden, unauthorized } from "../lib/errors.ts";
import { sha256 } from "../lib/ids.ts";

export const SESSION_COOKIE = "sr_session";
export const WORKSPACE_HEADER = "x-workspace-id";
/** Refresh lastActiveAt at most this often, to avoid a write on every request. */
const TOUCH_MS = 5 * 60_000;

const ROLE_RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };

export function setSessionCookie(app: FastifyInstance, reply: FastifyReply, token: string, expires: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: app.ctx.env.NODE_ENV === "production",
    expires,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

/** Reads the session cookie on every request and fills `request.auth` when it is valid. */
export function registerAuth(app: FastifyInstance) {
  app.decorateRequest("auth", undefined);

  app.addHook("preHandler", async (req) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return;
    const { db } = app.ctx;
    const now = new Date();
    const [row] = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, now)))
      .limit(1);
    if (!row || row.user.suspendedAt) return;

    const mine = await db
      .select({ workspaceId: memberships.workspaceId, role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.userId, row.user.id), eq(memberships.status, "active")))
      .orderBy(asc(memberships.createdAt));
    const asked = req.headers[WORKSPACE_HEADER];
    const pick = (typeof asked === "string" && mine.find((m) => m.workspaceId === asked)) || mine[0];
    if (!pick) return;

    if (now.getTime() - row.session.lastActiveAt.getTime() > TOUCH_MS) {
      await db.update(sessions).set({ lastActiveAt: now }).where(eq(sessions.id, row.session.id));
    }
    req.auth = { user: row.user, session: row.session, workspaceId: pick.workspaceId, role: pick.role };
  });
}

/** Route guard: the caller must be signed in. */
export async function requireAuth(req: FastifyRequest) {
  if (!req.auth) throw unauthorized();
}

/** Route guard: the caller must hold at least this role in the active workspace. */
export function requireRole(min: Role) {
  return async (req: FastifyRequest) => {
    if (!req.auth) throw unauthorized();
    if (ROLE_RANK[req.auth.role] < ROLE_RANK[min]) throw forbidden(`This needs the ${min} role or higher.`);
  };
}

/** Narrows `req.auth` for handlers that run after requireAuth. */
export function authOf(req: FastifyRequest) {
  if (!req.auth) throw unauthorized();
  return req.auth;
}
