import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.ts";
import { memberships, notifications, users, type NotifyEvent } from "../../db/schema/index.ts";
import type { Role } from "../../db/schema/workspaces.ts";
import { newId } from "../../lib/ids.ts";
import { DEFAULT_PREFS } from "../account/service.ts";

type Kind = (typeof notifications.$inferInsert)["kind"];
const KEEP_DAYS = 90;
const LIST_LIMIT = 50;

/**
 * Puts a notification in the bell of the workspace's active members.
 * - `event`: follows each person's "In app" setting for that event (Settings → Notifications).
 * - `roles`: only these roles (billing notices go to owners and admins).
 * - `key`: the same key never lands twice for a person, so retries are safe.
 * Call it inside the transaction that makes the change, so the two are saved together.
 */
export async function notifyMembers(
  tx: Db | Tx,
  workspaceId: string,
  n: { kind: Kind; key: string; text: string; href: string; event?: NotifyEvent; roles?: Role[]; except?: string },
) {
  const members = await tx
    .select({ userId: users.id, role: memberships.role, prefs: users.notificationPrefs })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.status, "active")));
  const to = members.filter(
    (m) =>
      m.userId !== n.except &&
      (!n.roles || n.roles.includes(m.role)) &&
      (!n.event || ((m.prefs ?? DEFAULT_PREFS)[n.event]?.inApp ?? DEFAULT_PREFS[n.event].inApp)),
  );
  if (!to.length) return 0;
  await tx
    .insert(notifications)
    .values(to.map((m) => ({ id: newId("ntf"), userId: m.userId, workspaceId, kind: n.kind, key: n.key, text: n.text.slice(0, 300), href: n.href })))
    .onConflictDoNothing();
  return to.length;
}

export async function list(db: Db, userId: string, workspaceId: string) {
  const rows = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.workspaceId, workspaceId)))
    .orderBy(desc(notifications.createdAt))
    .limit(LIST_LIMIT);
  return rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text, href: r.href, read: !!r.readAt, at: r.createdAt.toISOString() }));
}

/** Marks some (or, with no ids, all) of the person's notifications in this workspace as read. */
export async function markRead(db: Db, userId: string, workspaceId: string, ids?: string[]) {
  const mine = and(eq(notifications.userId, userId), eq(notifications.workspaceId, workspaceId), isNull(notifications.readAt));
  await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(ids ? and(mine, inArray(notifications.id, ids)) : mine);
}

export async function unreadCount(db: Db, userId: string, workspaceId: string) {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.workspaceId, workspaceId), isNull(notifications.readAt)));
  return r?.n ?? 0;
}

/** Background job: notifications older than 90 days are removed. */
export async function pruneNotifications(db: Db, now = new Date()) {
  const gone = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, new Date(now.getTime() - KEEP_DAYS * 86_400_000)))
    .returning({ id: notifications.id });
  return gone.length;
}
