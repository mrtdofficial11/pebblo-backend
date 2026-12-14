import { eq } from "drizzle-orm";
import { users } from "../src/db/schema/index.ts";
import type { ErrorReporter } from "../src/lib/error-reporter.ts";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp, API_PREFIX } from "../src/app.ts";
import { loadEnv } from "../src/config/env.ts";
import { openDatabase, type Database } from "../src/db/client.ts";
import { memoryMailer } from "../src/lib/mailer.ts";
import type { DnsResolver } from "../src/modules/sites/dns.ts";
import { memoryStorage, type Storage } from "../src/lib/storage.ts";

export const ORIGIN = "http://localhost:5173";

/** A fresh app on an in-memory database for each test file. */
export async function setup(opts: { rateLimit?: boolean; env?: Record<string, string>; fetch?: typeof fetch; dns?: DnsResolver; storage?: Storage; errors?: ErrorReporter } = {}) {
  const env = loadEnv({ NODE_ENV: "test", APP_ORIGIN: ORIGIN, LOG_LEVEL: "silent", ...opts.env });
  const database: Database = await openDatabase({ dataDir: "memory" });
  await database.migrate();
  const mailer = memoryMailer();
  const app = await buildApp({ env, db: database.db, mailer, logger: false, rateLimit: opts.rateLimit ?? false, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.dns ? { dns: opts.dns } : {}), storage: opts.storage ?? memoryStorage(), ...(opts.errors ? { errors: opts.errors } : {}) });
  await app.ready();
  return {
    app,
    db: database.db,
    mailer,
    close: async () => {
      await app.close();
      await database.close();
    },
  };
}

/** Keeps cookies between calls, like a browser. */
export function client(app: FastifyInstance) {
  let cookie = "";
  let workspace: string | undefined;
  const call = async (method: InjectOptions["method"], path: string, body?: unknown) => {
    const res = await app.inject({
      method,
      url: `${API_PREFIX}${path}`,
      headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(workspace ? { "x-workspace-id": workspace } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    const set = res.cookies.find((c) => c.name === "sr_session");
    if (set) cookie = set.value ? `sr_session=${set.value}` : "";
    return { status: res.statusCode, body: res.body ? (res.json() as any) : undefined };
  };
  return {
    get: (p: string) => call("GET", p),
    post: (p: string, b?: unknown) => call("POST", p, b ?? {}),
    put: (p: string, b: unknown) => call("PUT", p, b),
    patch: (p: string, b: unknown) => call("PATCH", p, b),
    del: (p: string, b?: unknown) => call("DELETE", p, b),
    useWorkspace: (id: string) => (workspace = id),
    signedIn: () => cookie !== "",
    cookie: () => cookie,
  };
}

let n = 0;
/** Signs up a new user and returns their client. */
/** Signs up a new person. Their email is confirmed unless `verified: false` (most actions need a confirmed email). */
export async function signUp(app: FastifyInstance, name = "Asha Rao", opts: { verified?: boolean } = {}) {
  const c = client(app);
  const email = `user${++n}-${Date.now()}@example.com`;
  const res = await c.post("/auth/signup", { name, email, password: "correct-horse-1" });
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.body)}`);
  if (opts.verified !== false) await app.ctx.db.update(users).set({ emailVerified: true }).where(eq(users.id, res.body.user.id));
  return { c, email, user: res.body.user };
}
