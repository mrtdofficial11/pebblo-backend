import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("0.0.0.0"),
  /** Empty means the embedded database (PGlite). Required in production. */
  DATABASE_URL: z.string().optional().transform((v) => v?.trim() || undefined),
  /** Folder of the embedded development database, used when DATABASE_URL is empty. */
  PGLITE_DIR: z.string().trim().min(1).default(".data/pglite"),
  APP_ORIGIN: z
    .string()
    .default("http://localhost:5173")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  SESSION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** "console" logs emails (development). "resend" uses Resend's API; "smtp" any SMTP server. */
  MAIL_DRIVER: z.enum(["console", "resend", "smtp"]).default("console"),
  /** The sender, e.g. "Pebblo <hello@mail.yourdomain.com>". The domain must be verified with the provider. */
  MAIL_FROM: z.string().default("Pebblo <hello@localhost>"),
  MAIL_REPLY_TO: z.string().optional().transform((v) => v?.trim() || undefined),
  RESEND_API_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  RESEND_API_URL: z.string().url().default("https://api.resend.com"),
  /** smtp://user:pass@host:587 (STARTTLS) or smtps://user:pass@host:465. */
  SMTP_URL: z.string().optional().transform((v) => v?.trim() || undefined),
  /** "mock" marks payments as paid without charging. "gateways" uses Razorpay (INR) and Stripe (USD). */
  PAYMENTS_PROVIDER: z.enum(["mock", "gateways"]).default("mock"),
  RAZORPAY_KEY_ID: z.string().optional().transform((v) => v?.trim() || undefined),
  RAZORPAY_KEY_SECRET: z.string().optional().transform((v) => v?.trim() || undefined),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().transform((v) => v?.trim() || undefined),
  STRIPE_SECRET_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  STRIPE_WEBHOOK_SECRET: z.string().optional().transform((v) => v?.trim() || undefined),
  RAZORPAY_API_URL: z.string().url().default("https://api.razorpay.com/v1"),
  STRIPE_API_URL: z.string().url().default("https://api.stripe.com/v1"),
  /** GST on INR payments, in percent. USD sales are treated as exports with no GST (check with your accountant). */
  GST_PERCENT: z.coerce.number().min(0).max(28).default(18),
  /** Printed on invoices. */
  SELLER_GSTIN: z.string().optional().transform((v) => v?.trim() || undefined),
  /** The seller block on invoices: legal name, address (lines separated by "|"), and state for GST. */
  SELLER_NAME: z.string().trim().default("Pebblo"),
  SELLER_ADDRESS: z.string().optional().transform((v) => v?.trim() || undefined),
  /** A state name from config/gst-states.ts. Taken from SELLER_GSTIN when that is set. */
  SELLER_STATE: z.string().optional().transform((v) => v?.trim() || undefined),
  /** SAC code printed on invoice lines. Confirm the right code with your accountant. */
  INVOICE_SAC: z.string().trim().default("998314"),
  /** Letter of Undertaking ARN for exporting services without IGST (USD invoices). */
  SELLER_LUT: z.string().optional().transform((v) => v?.trim() || undefined),
  /** "anthropic" calls Claude (needs ANTHROPIC_API_KEY); "mock" returns canned replies for tests and offline work. */
  AI_PROVIDER: z.enum(["anthropic", "mock"]).optional(),
  AI_MODEL: z.string().default("claude-opus-5-5"),
  /**
   * Builder credits follow what the AI actually used: one credit per AI_TOKENS_PER_CREDIT "weighted tokens",
   * where weighted = input tokens + output tokens × AI_OUTPUT_WEIGHT (output costs more than input).
   * Set both from your model's current price so one credit costs you well under what you charge for it.
   * A plan request is never under 1 credit and a build never under 2.
   */
  AI_TOKENS_PER_CREDIT: z.coerce.number().int().min(100).default(10_000),
  AI_OUTPUT_WEIGHT: z.coerce.number().min(1).max(20).default(5),
  /**
   * Published apps live at <name>.<SITES_DOMAIN>, served by this server. Use a domain of its own (not a
   * subdomain of the app's), so a published app can never read the app's cookies. Dev: *.localhost works
   * in browsers without DNS setup.
   */
  SITES_DOMAIN: z.string().default("localhost:4000").transform((v) => v.trim().toLowerCase()),
  /** What custom domains point their CNAME at. Defaults to cname.<SITES_DOMAIN>. */
  SITES_CNAME_TARGET: z.string().optional().transform((v) => v?.trim().toLowerCase().replace(/\.$/, "") || undefined),
  /** Where uploaded and published files are kept: "disk" (development) or "s3" (any S3-compatible store, e.g. Cloudflare R2). */
  STORAGE_DRIVER: z.enum(["disk", "s3"]).default("disk"),
  STORAGE_DIR: z.string().default(".data/storage"),
  /** e.g. https://<account>.r2.cloudflarestorage.com or https://s3.ap-south-1.amazonaws.com */
  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().optional().transform((v) => v?.trim() || undefined),
  /** "auto" for R2. */
  S3_REGION: z.string().default("auto"),
  S3_ACCESS_KEY_ID: z.string().optional().transform((v) => v?.trim() || undefined),
  S3_SECRET_ACCESS_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  /** For apex domains (yoursalon.in), which cannot have a CNAME: the IPv4 address to point an A record at. */
  SITES_IP: z.string().optional().transform((v) => v?.trim() || undefined),
  /** Where this API is reachable from a browser; used for the GitHub sign-in callback. */
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  /** A GitHub OAuth app. Without these, public repos can still be imported but GitHub cannot be connected. */
  GITHUB_CLIENT_ID: z.string().optional().transform((v) => v?.trim() || undefined),
  GITHUB_CLIENT_SECRET: z.string().optional().transform((v) => v?.trim() || undefined),
  GITHUB_API_URL: z.string().url().default("https://api.github.com"),
  GITHUB_WEB_URL: z.string().url().default("https://github.com"),
  GITLAB_API_URL: z.string().url().default("https://gitlab.com/api/v4"),
  /** 32 bytes, base64. Encrypts stored access tokens. Required in production; dev and tests use a fixed key. */
  ENCRYPTION_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  /** Run background jobs (re-scans, billing, emails, clean-up) on this server. Safe on several servers; turn off for API-only replicas. */
  RUN_JOBS: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  /** On shutdown, how long to keep answering after readiness fails, so the load balancer can stop sending traffic. */
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).max(60_000).default(0),
  /** Error tracking: a Sentry DSN (or GlitchTip / Bugsink, which speak the same protocol). Empty: errors are only logged. */
  SENTRY_DSN: z.string().optional().transform((v) => v?.trim() || undefined),
  SENTRY_ENVIRONMENT: z.string().optional().transform((v) => v?.trim() || undefined),
  /** Bearer token for GET /internal/metrics. Empty: only the private network may read it. */
  METRICS_TOKEN: z.string().optional().transform((v) => v?.trim() || undefined),
  /** Where Help page support messages are emailed (falls back to MAIL_REPLY_TO). */
  SUPPORT_EMAIL: z.string().email().optional().or(z.literal("").transform(() => undefined)),
  /**
   * The admin console (a separate app, see pebblo-console): who may use it (comma-separated emails, verified, and with
   * two-factor sign-in turned on in production), the console's address(es), and optionally the only IPs allowed.
   */
  ADMIN_EMAILS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)),
  ADMIN_ORIGIN: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean)),
  ADMIN_IPS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  /**
   * Support teammates: a limited admin console (look people up, confirm emails, sign out devices, resend emails,
   * post on the status page). No revenue, payments, plan changes, suspensions, deletions or announcements.
   */
  SUPPORT_EMAILS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)),
  /** People who may post incidents on the status page (comma-separated emails; their email must be verified). */
  STAFF_EMAILS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)),
  /** Built-in alerts: a Slack or Discord incoming webhook, and/or email addresses (comma-separated). */
  ALERT_WEBHOOK_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),
  ALERT_EMAILS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  /** While a problem lasts, remind every this many hours. */
  ALERT_REPEAT_HOURS: z.coerce.number().min(1).max(168).default(6),
  /** Pinged every minute while background jobs run (Healthchecks.io, Better Stack, Cronitor), so you hear when they stop. */
  HEARTBEAT_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),
  /** Daily encrypted database backups to storage (needs DATABASE_URL and the PostgreSQL client tools). */
  BACKUPS: z.enum(["on", "off"]).default("off"),
  /** 32 random bytes, base64. Encrypts backups. Keep a copy somewhere other than this server: without it, backups cannot be restored. */
  BACKUP_ENCRYPTION_KEY: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined)
    .refine((v) => !v || Buffer.from(v, "base64").length === 32, "BACKUP_ENCRYPTION_KEY must be 32 random bytes, base64."),
  /** A separate bucket for backups (recommended, with object lock or versioning). Default: the files bucket, under backups/. */
  BACKUP_S3_BUCKET: z.string().optional().transform((v) => v?.trim() || undefined),
  BACKUP_EVERY_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  /** The running version (a git commit or tag), shown with each error. The Docker image sets it at build time. */
  RELEASE: z.string().optional().transform((v) => v?.trim() || undefined),
});

export type Env = Omit<z.infer<typeof schema>, "AI_PROVIDER"> & { AI_PROVIDER: "anthropic" | "mock" };

/** Reads and checks environment variables once. Fails fast with a clear message. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment variables:\n${lines}`);
  }
  const env = {
    ...parsed.data,
    AI_PROVIDER: parsed.data.AI_PROVIDER ?? (parsed.data.NODE_ENV === "test" ? "mock" : "anthropic"),
    // Admins may also post on the status page.
    STAFF_EMAILS: [...new Set([...parsed.data.STAFF_EMAILS, ...parsed.data.ADMIN_EMAILS, ...parsed.data.SUPPORT_EMAILS])] as string[],
  } as const;
  if (env.NODE_ENV === "production" && !env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required in production.");
  }
  if (env.NODE_ENV === "production" && env.DATABASE_URL && !dbConnectionIsSafe(env.DATABASE_URL)) {
    throw new Error(
      "DATABASE_URL points at a database on another machine without a verified encrypted connection. Add " +
        "?sslmode=verify-full&sslrootcert=/certs/<the CA file> (for Supabase: its CA certificate, see deploy/README.md).",
    );
  }
  if (env.STORAGE_DRIVER === "s3" && !(env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY)) {
    throw new Error("STORAGE_DRIVER=s3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.");
  }
  if (env.S3_ENDPOINT && new URL(env.S3_ENDPOINT).pathname.replace(/\/+$/, "") !== "") {
    throw new Error(
      `S3_ENDPOINT must be the address without the bucket name (e.g. https://<account>.r2.cloudflarestorage.com); put the bucket in S3_BUCKET.`,
    );
  }
  if (env.NODE_ENV === "production" && env.STORAGE_DRIVER === "disk") {
    throw new Error("STORAGE_DRIVER=disk is not allowed in production: files would be lost on redeploy and missing on other servers. Use s3.");
  }
  if (env.MAIL_DRIVER === "resend" && !env.RESEND_API_KEY) throw new Error("MAIL_DRIVER=resend needs RESEND_API_KEY.");
  if (env.MAIL_DRIVER === "smtp" && !env.SMTP_URL) throw new Error("MAIL_DRIVER=smtp needs SMTP_URL.");
  if (env.NODE_ENV === "production" && env.MAIL_DRIVER === "console") {
    throw new Error("MAIL_DRIVER=console is not allowed in production: sign-up codes would never arrive. Use resend or smtp.");
  }
  if (env.NODE_ENV === "production" && /@localhost>?$/.test(env.MAIL_FROM)) throw new Error("Set MAIL_FROM to an address on your verified domain.");
  if (env.NODE_ENV === "production") {
    const sites = env.SITES_DOMAIN.replace(/:\d+$/, "");
    if (sites === "localhost") throw new Error("Set SITES_DOMAIN to the domain published apps live under.");
    for (const origin of [...env.APP_ORIGIN, env.API_PUBLIC_URL]) {
      const host = new URL(origin).hostname;
      if (host === sites || host.endsWith(`.${sites}`) || sites.endsWith(`.${host}`)) {
        throw new Error(`SITES_DOMAIN must be a separate domain from ${host}, so published apps cannot read Pebblo's cookies.`);
      }
    }
  }
  if (env.NODE_ENV === "production" && env.PAYMENTS_PROVIDER === "mock") {
    throw new Error("PAYMENTS_PROVIDER=mock is not allowed in production.");
  }
  if (env.NODE_ENV === "production" && env.AI_PROVIDER === "mock") {
    throw new Error("AI_PROVIDER=mock is not allowed in production.");
  }
  if (env.PAYMENTS_PROVIDER === "gateways" && !(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) && !env.STRIPE_SECRET_KEY) {
    throw new Error("PAYMENTS_PROVIDER=gateways needs Razorpay keys, Stripe keys, or both.");
  }
  if (env.NODE_ENV === "production" && env.PAYMENTS_PROVIDER === "gateways" && ((env.RAZORPAY_KEY_ID && !env.RAZORPAY_WEBHOOK_SECRET) || (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET))) {
    throw new Error("Set RAZORPAY_WEBHOOK_SECRET / STRIPE_WEBHOOK_SECRET in production, so payments are confirmed even if the browser closes.");
  }
  if (env.BACKUPS === "on" && !env.DATABASE_URL) throw new Error("BACKUPS=on needs DATABASE_URL: the embedded development database is not backed up.");
  if (env.NODE_ENV === "production" && env.BACKUPS === "on" && !env.BACKUP_ENCRYPTION_KEY) {
    throw new Error("Set BACKUP_ENCRYPTION_KEY (32 random bytes, base64) so backups are encrypted, and keep a copy off this server.");
  }
  if (env.NODE_ENV === "production" && !env.ENCRYPTION_KEY) {
    throw new Error("ENCRYPTION_KEY is required in production (32 random bytes, base64).");
  }
  if (env.ENCRYPTION_KEY && Buffer.from(env.ENCRYPTION_KEY, "base64").length !== 32) {
    throw new Error("ENCRYPTION_KEY must be 32 bytes, base64-encoded.");
  }
  return env;
}

/**
 * A database on the same machine or Docker network may connect without TLS. Anything else (Supabase, a managed
 * Postgres) must check the server's certificate: sslmode=verify-full, or verify-ca with the provider's own CA.
 */
export function dbConnectionIsSafe(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (["localhost", "127.0.0.1", "::1", "postgres"].includes(host)) return true;
  const mode = u.searchParams.get("sslmode");
  return mode === "verify-full" || (mode === "verify-ca" && !!u.searchParams.get("sslrootcert"));
}
