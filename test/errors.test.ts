import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ErrorEvent } from "@sentry/node";
import { memoryReporter, scrubEvent, sentryReporter } from "../src/lib/error-reporter.ts";
import { API_PREFIX } from "../src/app.ts";
import { memoryStorage } from "../src/lib/storage.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

describe("error reports", () => {
  const errors = memoryReporter();
  const storage = memoryStorage();
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    // Storage that breaks on reads, the way a bug or an outage would.
    t = await setup({ errors, storage: { ...storage, get: async () => { throw new Error("disk exploded for someone@example.com"); } } });
  });
  afterAll(() => t.close());

  it("reports unexpected errors with the request ID and who it happened to, but not expected ones", async () => {
    const s = await signUp(t.app);
    const p = (await s.c.post("/projects", { name: "Glow" })).body;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
    await t.app.inject({ method: "PUT", url: `${API_PREFIX}/projects/${p.id}/assets?path=public/a.png`, headers: { "content-type": "application/octet-stream", origin: ORIGIN, cookie: s.c.cookie() }, payload: png });
    const res = await t.app.inject({ url: `${API_PREFIX}/projects/${p.id}/assets/raw/a.png`, headers: { cookie: s.c.cookie(), "x-request-id": "req-abcdef123456" } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: "internal", requestId: "req-abcdef123456" });
    expect(res.body).not.toContain("exploded");
    expect(errors.events).toHaveLength(1);
    expect(errors.events[0]!.context).toMatchObject({ requestId: "req-abcdef123456", method: "GET", route: `${API_PREFIX}/projects/:id/assets/raw/*`, userId: s.user.id });

    // 4xx are the caller's mistake, not ours.
    await s.c.get("/projects/prj_missing");
    await s.c.post("/projects", {});
    expect(errors.events).toHaveLength(1);
  });
});

describe("scrubbing", () => {
  it("removes cookies, secrets, bodies, emails and IPs before sending", () => {
    const event = scrubEvent({
      type: undefined,
      message: "Login failed for asha@example.com",
      request: {
        url: "https://api.example.com/api/v1/email/unsubscribe?token=secret123&x=1",
        query_string: "token=secret123&x=1",
        cookies: { sr_session: "abc" },
        data: { password: "hunter2" },
        headers: { cookie: "sr_session=abc", authorization: "Bearer x", "stripe-signature": "t=1", "user-agent": "Firefox" },
      },
      user: { id: "usr_1", email: "asha@example.com", ip_address: "203.0.113.9" },
      exception: { values: [{ type: "Error", value: "No user ravi.k@shop.in" }] },
      breadcrumbs: [{ message: "fetch", data: { url: "https://x.test/reset?code=999" } }],
    } as ErrorEvent);
    const text = JSON.stringify(event);
    for (const secret of ["asha@", "ravi.k@", "secret123", "sr_session", "hunter2", "Bearer", "203.0.113.9", "t=1", "code=999"]) expect(text).not.toContain(secret);
    expect(event.user).toEqual({ id: "usr_1" });
    expect(event.request?.headers).toEqual({ "user-agent": "Firefox" });
    expect(event.request?.url).toBe("https://api.example.com/api/v1/email/unsubscribe?token=[removed]&x=1");
  });
});

describe("Sentry", () => {
  it("sends scrubbed events to the DSN", async () => {
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        bodies.push((req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString());
        res.writeHead(200).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const reporter = await sentryReporter({ dsn: `http://publickey@127.0.0.1:${port}/42`, environment: "test", release: "abc123" });
      // Built at run time, so the test's own source lines (which Sentry sends) never contain the address.
      const address = ["meera", "example.com"].join("@");
      reporter.capture(new Error(`Payment failed for ${address}`), { userId: "usr_9", requestId: "req-1", job: "billing" });
      expect(await reporter.flush(5000)).toBe(true);
      const all = bodies.join("\n");
      expect(all).toContain("Payment failed for [email]");
      expect(all).not.toContain(address);
      expect(all).toContain('"release":"abc123"');
      expect(all).toContain('"requestId":"req-1"');
      expect(all).toContain('"id":"usr_9"');
    } finally {
      server.close();
    }
  });
});
