import { randomUUID } from "node:crypto";
import Fastify, { type FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Env } from "./config/env.ts";
import type { Db } from "./db/client.ts";
import { consoleMailer, reliableMailer, resendDriver, smtpDriver, type Mailer } from "./lib/mailer.ts";
import { registerAuth, WORKSPACE_HEADER } from "./plugins/auth.ts";
import { registerErrorHandler } from "./plugins/errors.ts";
import { registerOriginCheck } from "./plugins/security.ts";
import { registerVerifiedCheck } from "./plugins/verified.ts";
import "./plugins/context.ts";
import { healthRoutes } from "./modules/health/routes.ts";
import { authRoutes } from "./modules/auth/routes.ts";
import { accountRoutes } from "./modules/account/routes.ts";
import { workspaceRoutes } from "./modules/workspaces/routes.ts";
import { projectRoutes } from "./modules/projects/routes.ts";
import { billingRoutes } from "./modules/billing/routes.ts";
import { builderRoutes } from "./modules/builder/routes.ts";
import { scanRoutes } from "./modules/scans/routes.ts";
import { fixRoutes } from "./modules/fixes/routes.ts";
import { anthropicProvider } from "./modules/builder/ai/anthropic.ts";
import { mockProvider } from "./modules/builder/ai/mock.ts";
import type { AiProvider } from "./modules/builder/ai/types.ts";
import { gitHubClient, gitLabClient } from "./modules/github/client.ts";
import { githubRoutes } from "./modules/github/routes.ts";
import { importRoutes } from "./modules/imports/routes.ts";
import { secretBox } from "./lib/crypto.ts";
import { paymentRoutes, webhookRoutes } from "./modules/payments/routes.ts";
import { emailRoutes } from "./modules/email/routes.ts";
import { publicResolver, type DnsResolver } from "./modules/sites/dns.ts";
import { siteRoutes } from "./modules/sites/routes.ts";
import { diskStorage, s3Storage, type Storage } from "./lib/storage.ts";
import { noReporter, sentryReporter, type ErrorReporter } from "./lib/error-reporter.ts";
import { createMetrics, type Metrics } from "./ops/metrics.ts";
import { statusRoutes } from "./modules/status/routes.ts";
import { supportRoutes } from "./modules/support/routes.ts";
import { publicRoutes } from "./modules/public/routes.ts";
import { adminRoutes } from "./modules/admin/routes.ts";
import { notificationRoutes } from "./modules/notifications/routes.ts";
import { publicFetch } from "./lib/public-fetch.ts";
import { safeEqual } from "./lib/ids.ts";
import { serveSites, tlsAllowed } from "./modules/sites/serve.ts";
import { mockGateway } from "./modules/payments/gateways/mock.ts";
import { razorpayGateway } from "./modules/payments/gateways/razorpay.ts";
import { stripeGateway } from "./modules/payments/gateways/stripe.ts";

export const API_PREFIX = "/api/v1";

export interface BuildOptions {
  env: Env;
  db: Db;
  /** Uploaded and published files. Tests pass in-memory storage. */
  storage?: Storage;
  /** Where unexpected errors are reported. Defaults to Sentry when SENTRY_DSN is set. */
  errors?: ErrorReporter;
  /** DNS lookups for custom domains. Tests pass a fake. */
  dns?: DnsResolver;
  publicFetch?: typeof fetch;
  /** Defaults to the console mailer. Tests pass an in-memory one. */
  mailer?: Mailer;
  /** Defaults to AI_PROVIDER from the environment. Tests can pass their own. */
  ai?: AiProvider;
  /** Used for GitHub and GitLab calls. Tests pass a fake. */
  fetch?: typeof fetch;
  logger?: FastifyServerOptions["logger"];
  /** Per-route rate limits on auth and email endpoints. Tests turn them off except where they test them. */
  rateLimit?: boolean;
}

/** Builds the app without listening, so tests can call it with `app.inject()`. */
export async function buildApp({ env, db, mailer, ai, dns, storage, errors, fetch: fetchImpl = fetch, publicFetch: publicFetchImpl, logger, rateLimit: limits = true }: BuildOptions) {
  const metrics = createMetrics(db);
  const app = Fastify({
    logger: logger ?? { level: env.LOG_LEVEL, redact: ["req.headers.cookie", "req.headers.authorization", "mail.text"] },
    trustProxy: env.NODE_ENV === "production",
    bodyLimit: 1_048_576,
    // Keeps the proxy's request ID (Caddy sends X-Request-Id) when it looks sane, so one ID follows a request through the logs.
    genReqId: (req) => {
      const given = req.headers["x-request-id"];
      return typeof given === "string" && /^[\w.:-]{8,128}$/.test(given) ? given : randomUUID();
    },
  });
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });
  app.decorate("ctx", {
    env,
    db,
    mailer:
      mailer ??
      (env.MAIL_DRIVER === "resend"
        ? reliableMailer(resendDriver({ fetch: fetchImpl, apiUrl: env.RESEND_API_URL, apiKey: env.RESEND_API_KEY!, from: env.MAIL_FROM, ...(env.MAIL_REPLY_TO ? { replyTo: env.MAIL_REPLY_TO } : {}) }), app.log)
        : env.MAIL_DRIVER === "smtp"
          ? reliableMailer(smtpDriver({ url: env.SMTP_URL!, from: env.MAIL_FROM, ...(env.MAIL_REPLY_TO ? { replyTo: env.MAIL_REPLY_TO } : {}) }), app.log)
          : consoleMailer(app.log)),
    log: app.log,
    errors: counted(errors ?? (env.SENTRY_DSN ? await sentryReporter({ dsn: env.SENTRY_DSN, environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV, release: env.RELEASE }) : noReporter), metrics),
    metrics,
    fetch: fetchImpl,
    ai: ai ?? (env.AI_PROVIDER === "mock" ? mockProvider : anthropicProvider({ model: env.AI_MODEL, log: app.log })),
    github: gitHubClient({ fetch: fetchImpl, apiUrl: env.GITHUB_API_URL, webUrl: env.GITHUB_WEB_URL, clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }),
    gitlab: gitLabClient({ fetch: fetchImpl, apiUrl: env.GITLAB_API_URL }),
    box: secretBox(env.ENCRYPTION_KEY),
    dns: dns ?? publicResolver(),
    publicFetch: publicFetchImpl ?? (fetchImpl === fetch ? publicFetch() : fetchImpl),
    storage:
      storage ??
      (env.STORAGE_DRIVER === "s3"
        ? s3Storage({ fetch: fetchImpl, endpoint: env.S3_ENDPOINT!, bucket: env.S3_BUCKET!, region: env.S3_REGION, accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! })
        : diskStorage(env.STORAGE_DIR)),
    payments: {
      mode: env.PAYMENTS_PROVIDER,
      mock: mockGateway,
      ...(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
        ? { razorpay: razorpayGateway({ fetch: fetchImpl, apiUrl: env.RAZORPAY_API_URL, keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET, ...(env.RAZORPAY_WEBHOOK_SECRET ? { webhookSecret: env.RAZORPAY_WEBHOOK_SECRET } : {}) }) }
        : {}),
      ...(env.STRIPE_SECRET_KEY
        ? { stripe: stripeGateway({ fetch: fetchImpl, apiUrl: env.STRIPE_API_URL, secretKey: env.STRIPE_SECRET_KEY, appOrigin: env.APP_ORIGIN[0]!, ...(env.STRIPE_WEBHOOK_SECRET ? { webhookSecret: env.STRIPE_WEBHOOK_SECRET } : {}) }) }
        : {}),
    },
  });

  // Accept an empty body sent with a JSON content type (common for POST /auth/logout from fetch wrappers).
  // Non-empty bodies still go through Fastify's safe JSON parser.
  const json = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) =>
    body === "" ? done(null, undefined) : json(req, body as string, done),
  );

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandler(app);

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: [...env.APP_ORIGIN, ...env.ADMIN_ORIGIN],
    credentials: true,
    allowedHeaders: ["content-type", WORKSPACE_HEADER],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    // Lets the app read the file name of downloads (data export, invoice PDFs).
    exposedHeaders: ["content-disposition"],
  });
  await app.register(cookie);
  if (limits) await app.register(rateLimit, { global: false });
  registerOriginCheck(app);
  registerAuth(app);
  registerVerifiedCheck(app, API_PREFIX);

  // Request timing by route pattern; published-site requests are counted on their own.
  app.addHook("onResponse", async (req, reply) => {
    if (req.servedSite) return metrics.siteRequest(reply.statusCode);
    metrics.observeRequest(req.method, req.routeOptions?.url ?? "unmatched", reply.statusCode, reply.elapsedTime / 1000);
  });
  // Prometheus. Caddy never forwards /internal/*; scrapers on the private network, or anyone with METRICS_TOKEN, may read it.
  app.get("/internal/metrics", async (req, reply) => {
    const token = env.METRICS_TOKEN;
    const bearer = req.headers.authorization?.replace(/^Bearer /i, "");
    const allowed = token ? !!bearer && safeEqual(bearer, token) : isPrivateAddress(req.socket.remoteAddress);
    if (!allowed) return reply.status(token ? 401 : 403).send();
    return reply.type(metrics.registry.contentType).header("cache-control", "no-store").send(await metrics.registry.metrics());
  });
  // Published apps are answered before any route (see modules/sites/serve.ts).
  app.addHook("onRequest", serveSites(app.ctx));
  // Caddy's on-demand TLS asks here before getting a certificate for a host.
  app.get("/internal/tls-allowed", async (req, reply) => {
    const domain = String((req.query as { domain?: string }).domain ?? "").slice(0, 260);
    return reply.status((await tlsAllowed(app.ctx, domain)) ? 200 : 404).send();
  });
  await app.register(healthRoutes);
  await app.register(
    async (api) => {
      await api.register(authRoutes);
      await api.register(accountRoutes);
      await api.register(workspaceRoutes);
      await api.register(projectRoutes);
      await api.register(billingRoutes);
      await api.register(builderRoutes);
      await api.register(scanRoutes);
      await api.register(fixRoutes);
      await api.register(githubRoutes);
      await api.register(importRoutes);
      await api.register(paymentRoutes);
      await api.register(webhookRoutes);
      await api.register(emailRoutes);
      await api.register(siteRoutes);
      await api.register(statusRoutes);
      await api.register(supportRoutes);
      await api.register(publicRoutes);
      await api.register(notificationRoutes);
      await api.register(adminRoutes);
    },
    { prefix: API_PREFIX },
  );
  return app;
}

/** Counts every reported error, then passes it on. */
function counted(reporter: ErrorReporter, metrics: Metrics): ErrorReporter {
  return { ...reporter, capture: (err, context) => (metrics.errorReported(), reporter.capture(err, context)) };
}

/** Loopback and private ranges (Docker networks, a VPC). */
export function isPrivateAddress(ip: string | undefined) {
  if (!ip) return false;
  const v4 = ip.replace(/^::ffff:/, "");
  if (v4 === "::1" || v4 === "127.0.0.1") return true;
  const m = /^(\d+)\.(\d+)\./.exec(v4);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^f[cd][0-9a-f]{2}:/i.test(ip);
}
