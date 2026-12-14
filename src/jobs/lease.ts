import { randomUUID } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { jobLeases } from "../db/schema/index.ts";
import type { Db } from "../db/client.ts";

/** This process's name in leases. */
export const SERVER_ID = `${process.env.HOSTNAME ?? "server"}-${randomUUID().slice(0, 8)}`;

/**
 * Runs `fn` only if this server can take the named lease (free, expired, or already ours).
 * With several servers, each scheduled job then runs on one of them per tick. The lease is held for
 * `ttlMs` at most, so a server that dies mid-job blocks the job only until it expires.
 * Returns false when another server holds it.
 */
export async function withLease(db: Db, name: string, ttlMs: number, fn: () => Promise<unknown>, holder = SERVER_ID): Promise<boolean> {
  const now = new Date();
  const until = new Date(now.getTime() + ttlMs);
  const taken = await db
    .insert(jobLeases)
    .values({ name, holder, until })
    .onConflictDoUpdate({
      target: jobLeases.name,
      set: { holder, until },
      setWhere: sql`${jobLeases.until} < ${now} or ${jobLeases.holder} = ${holder}`,
    })
    .returning({ name: jobLeases.name });
  if (!taken.length) return false;
  try {
    await fn();
  } finally {
    await db.update(jobLeases).set({ until: new Date(0) }).where(and(eq(jobLeases.name, name), eq(jobLeases.holder, holder)));
  }
  return true;
}

/** For tests and admin tools: leases that are currently held. */
export const heldLeases = (db: Db) => db.select().from(jobLeases).where(lt(sql`now()`, jobLeases.until));
