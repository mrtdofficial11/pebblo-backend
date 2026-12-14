import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

describe("auth", () => {
  it("signs up, starts a session and creates a Free workspace", async () => {
    const { c, user } = await signUp(t.app, "Asha Rao");
    expect(user).toMatchObject({ name: "Asha Rao", plan: "free", emailVerified: false });
    const me = await c.get("/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(user.email);
    const ws = await c.get("/workspace");
    expect(ws.body).toMatchObject({ name: "Asha's workspace", role: "owner" });
  });

  it("rejects a second account with the same email, in any letter case", async () => {
    const { email } = await signUp(t.app);
    const res = await client(t.app).post("/auth/signup", { name: "Other", email: email.toUpperCase(), password: "another-pass-1" });
    expect(res.status).toBe(409);
  });

  it("validates input with field messages", async () => {
    const res = await client(t.app).post("/auth/signup", { name: "A", email: "nope", password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_failed");
  });

  it("logs in with the right password only, and records both attempts", async () => {
    const { c, email } = await signUp(t.app);
    const fresh = client(t.app);
    expect((await fresh.post("/auth/login", { email, password: "wrong-password" })).status).toBe(401);
    expect((await fresh.post("/auth/login", { email, password: "correct-horse-1" })).status).toBe(200);
    const logins = await c.get("/me/logins");
    expect(logins.body.map((l: { result: string }) => l.result)).toEqual(expect.arrayContaining(["success", "failed"]));
  });

  it("gives the same answer for an unknown email as for a wrong password", async () => {
    const res = await client(t.app).post("/auth/login", { email: "nobody@example.com", password: "whatever-123" });
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe("Email or password is incorrect.");
  });

  it("keeps unconfirmed accounts to their own settings until the email is confirmed", async () => {
    const { c, email } = await signUp(t.app, "Asha Rao", { verified: false });
    // Account settings, notifications and reading stay open.
    expect((await c.get("/projects")).status).toBe(200);
    expect((await c.put("/me/appearance", { density: "compact", reducedMotion: false })).status).toBeLessThan(300);
    // Anything that creates, spends, publishes or emails others waits.
    const blocked = await c.post("/projects", { name: "My shop" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("email_unverified");
    expect((await c.post("/workspace/invites", { email: "someone@example.com", role: "editor" })).body.error.code).toBe("email_unverified");
    expect((await c.post("/billing/orders", { kind: "credits", packId: "pack-s", currency: "INR" })).body.error.code).toBe("email_unverified");
    // Confirming opens everything.
    const code = /(\d{6})/.exec(t.mailer.last(email)!.subject)![1]!;
    expect((await c.post("/auth/verify-email", { code })).status).toBe(204);
    expect((await c.post("/projects", { name: "My shop" })).status).toBe(201);
  });

  it("verifies email with the emailed code and refuses a wrong one", async () => {
    const { c, email } = await signUp(t.app, "Asha Rao", { verified: false });
    const code = /(\d{6})/.exec(t.mailer.last(email)!.subject)![1]!;
    const wrong = code === "000000" ? "111111" : "000000";
    expect((await c.post("/auth/verify-email", { code: wrong })).status).toBe(400);
    expect((await c.post("/auth/verify-email", { code })).status).toBe(204);
    expect((await c.get("/auth/me")).body.user.emailVerified).toBe(true);
  });

  it("resets a password by emailed link and signs out every device", async () => {
    const { c, email } = await signUp(t.app);
    expect((await client(t.app).post("/auth/forgot-password", { email })).status).toBe(204);
    expect((await client(t.app).post("/auth/forgot-password", { email: "ghost@example.com" })).status).toBe(204);
    const token = decodeURIComponent(/token=([^\s]+)/.exec(t.mailer.last(email)!.text)![1]!);
    expect((await client(t.app).post("/auth/reset-password", { token, password: "brand-new-pass-2" })).status).toBe(204);
    expect((await c.get("/auth/me")).status).toBe(401);
    expect((await client(t.app).post("/auth/reset-password", { token, password: "again-new-pass-3" })).status).toBe(400);
    expect((await client(t.app).post("/auth/login", { email, password: "brand-new-pass-2" })).status).toBe(200);
  });

  it("logs out and clears the session", async () => {
    const { c } = await signUp(t.app);
    expect((await c.post("/auth/logout")).status).toBe(204);
    expect((await c.get("/auth/me")).status).toBe(401);
  });

  it("saves onboarding answers", async () => {
    const { c } = await signUp(t.app);
    const res = await c.put("/auth/onboarding", { goal: "import", tools: ["lovable"], country: "India", currency: "USD" });
    expect(res.body.user).toMatchObject({ currency: "USD", onboarding: { goal: "import", tools: ["lovable"], country: "India" } });
  });

  it("accepts an empty JSON body on logout", async () => {
    const { c } = await signUp(t.app);
    const res = await t.app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { origin: "http://localhost:5173", "content-type": "application/json" } });
    expect(res.statusCode).toBe(204);
    expect((await c.get("/auth/me")).status).toBe(200);
  });

  it("blocks state-changing requests from other sites", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { origin: "https://evil.example" }, payload: { email: "a@b.co", password: "x" } });
    expect(res.statusCode).toBe(403);
  });
});
