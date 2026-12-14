import type { Metrics } from "../ops/metrics.ts";
import type { ErrorReporter } from "../lib/error-reporter.ts";
import type { FastifyBaseLogger } from "fastify";
import type { Env } from "../config/env.ts";
import type { Db } from "../db/client.ts";
import type { Mailer } from "../lib/mailer.ts";
import type { AiProvider } from "../modules/builder/ai/types.ts";
import type { GitHubClient, GitLabClient } from "../modules/github/client.ts";
import type { secretBox } from "../lib/crypto.ts";
import type { Gateways } from "../modules/payments/service.ts";
import type { DnsResolver } from "../modules/sites/dns.ts";
import type { Storage } from "../lib/storage.ts";
import type { users, sessions } from "../db/schema/index.ts";
import type { Role } from "../db/schema/workspaces.ts";

export interface AppContext {
  env: Env;
  db: Db;
  mailer: Mailer;
  ai: AiProvider;
  github: GitHubClient;
  gitlab: GitLabClient;
  /** Encrypts stored tokens. */
  box: ReturnType<typeof secretBox>;
  payments: Gateways;
  dns: DnsResolver;
  /** Fetch for addresses typed in by the public (Quick Check): refuses private networks. Tests pass a fake. */
  publicFetch: typeof fetch;
  storage: Storage;
  /** Unexpected errors also go here (Sentry when SENTRY_DSN is set). */
  errors: ErrorReporter;
  /** Prometheus metrics for this server (src/ops/metrics.ts). */
  metrics: Metrics;
  /** For outgoing calls (alert webhooks, heartbeats). Tests pass a fake. */
  fetch: typeof fetch;
  log: FastifyBaseLogger;
}

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;

export interface AuthState {
  user: UserRow;
  session: SessionRow;
  /** The workspace this request acts on, and the caller's role in it. */
  workspaceId: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    /** Set by the auth plugin when a valid session cookie is present. */
    auth?: AuthState;
    /** Set when a published site answered this request (counted apart from API requests). */
    servedSite?: boolean;
  }
}
