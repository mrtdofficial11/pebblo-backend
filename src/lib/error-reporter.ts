import type { ErrorEvent, EventHint } from "@sentry/node";

/** Where unexpected errors go, besides the log. */
export interface ErrorReporter {
  name: string;
  capture(err: unknown, context?: ErrorContext): void;
  /** Waits for queued reports to be sent (on shutdown). */
  flush(timeoutMs?: number): Promise<boolean>;
}

/** What helps find the problem, without personal data: ids, never emails, names or bodies. */
export type ErrorContext = {
  requestId?: string;
  method?: string;
  route?: string;
  userId?: string;
  workspaceId?: string;
  job?: string;
  scanId?: string;
};

export const noReporter: ErrorReporter = { name: "none", capture() {}, flush: async () => true };

export function memoryReporter(): ErrorReporter & { events: { err: unknown; context?: ErrorContext }[] } {
  const events: { err: unknown; context?: ErrorContext }[] = [];
  return { name: "memory", events, capture: (err, context) => void events.push({ err, context }), flush: async () => true };
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const SECRET_PARAM = /([?&](?:token|code|key|secret|password|signature|state)=)[^&#\s]*/gi;
const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-razorpay-signature|stripe-signature|x-hub-signature-256)$/i;
const clean = (s: string | undefined) => s?.replace(EMAIL, "[email]").replace(SECRET_PARAM, "$1[removed]");

/**
 * Removes personal data and secrets before an event leaves the server: cookies, auth and signature
 * headers, request bodies, IP addresses, emails anywhere in messages, and tokens in URLs.
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    delete event.request.cookies;
    delete event.request.data;
    if (event.request.headers) {
      for (const h of Object.keys(event.request.headers)) if (SECRET_HEADER.test(h)) delete event.request.headers[h];
    }
    event.request.url = clean(event.request.url);
    if (typeof event.request.query_string === "string") event.request.query_string = clean(`?${event.request.query_string}`)?.slice(1);
    else delete event.request.query_string;
  }
  if (event.user) event.user = event.user.id ? { id: event.user.id } : undefined;
  event.message = clean(event.message);
  for (const ex of event.exception?.values ?? []) {
    ex.value = clean(ex.value);
    // Source lines around each frame are kept (they make errors readable), cleaned like messages; local variables are dropped.
    for (const f of ex.stacktrace?.frames ?? []) {
      f.context_line = clean(f.context_line);
      f.pre_context = f.pre_context?.map((l) => clean(l)!);
      f.post_context = f.post_context?.map((l) => clean(l)!);
      delete f.vars;
    }
  }
  for (const b of event.breadcrumbs ?? []) {
    b.message = clean(b.message);
    if (b.data?.url) b.data.url = clean(String(b.data.url));
  }
  return event;
}

/** Sentry, or anything that speaks its protocol (GlitchTip, Bugsink, self-hosted Sentry). */
export async function sentryReporter(opts: { dsn: string; environment: string; release?: string }): Promise<ErrorReporter> {
  const Sentry = await import("@sentry/node");
  Sentry.init({
    dsn: opts.dsn,
    environment: opts.environment,
    release: opts.release,
    sendDefaultPii: false,
    // Errors only: no performance tracing or profiling.
    tracesSampleRate: 0,
    maxBreadcrumbs: 30,
    beforeSend: (event: ErrorEvent, _hint: EventHint) => scrubEvent(event),
  });
  return {
    name: "sentry",
    capture(err, context = {}) {
      Sentry.withScope((scope) => {
        const { userId, ...tags } = context;
        for (const [k, v] of Object.entries(tags)) if (v) scope.setTag(k, v);
        if (userId) scope.setUser({ id: userId });
        Sentry.captureException(err);
      });
    },
    flush: (ms = 2000) => Sentry.flush(ms),
  };
}
