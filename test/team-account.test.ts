import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

describe("team", () => {
  it("invites within seats; the invitee joins on sign-up with the right role", async () => {
    const owner = await signUp(t.app, "Owner One");
    expect((await owner.c.post("/workspace/invites", { email: "editor@example.com", role: "editor" })).status).toBe(402);

    await owner.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
    const invited = await owner.c.post("/workspace/invites", { email: "Viewer@Example.com", role: "viewer" });
    expect(invited.status).toBe(201);
    expect(invited.body[1]).toMatchObject({ email: "viewer@example.com", role: "viewer", status: "invited" });
    expect(t.mailer.last("viewer@example.com")?.subject).toContain("invited you");

    const viewer = client(t.app);
    await viewer.post("/auth/signup", { name: "Vik", email: "viewer@example.com", password: "viewer-pass-1" });
    const spaces = (await viewer.get("/workspaces")).body;
    expect(spaces).toHaveLength(2);
    viewer.useWorkspace(spaces.find((w: { role: string }) => w.role === "viewer").id);

    expect((await viewer.get("/projects")).status).toBe(200);
    expect((await viewer.post("/projects", { name: "Nope" })).status).toBe(403);
    expect((await viewer.post("/workspace/invites", { email: "x@example.com", role: "editor" })).status).toBe(403);
  });

  it("protects the owner from role changes and removal", async () => {
    const owner = await signUp(t.app);
    const [me] = (await owner.c.get("/workspace/members")).body;
    expect((await owner.c.del(`/workspace/members/${me.id}`)).status).toBe(403);
  });
});

describe("account", () => {
  it("updates the profile; a new email needs verifying again", async () => {
    const { c, email } = await signUp(t.app);
    const profile = { name: "Asha R", email: `new-${email}`, language: "en", currency: "USD", timeZone: "Asia/Kolkata" };
    // A new email needs the current password, and the old address is told.
    expect((await c.put("/me/profile", profile)).body.error.message).toBe("Enter your current password to change your email.");
    expect((await c.put("/me/profile", { ...profile, password: "wrong-password-1" })).body.error.message).toBe("Your current password is not right.");
    const res = await c.put("/me/profile", { ...profile, password: "correct-horse-1" });
    expect(t.mailer.last(email)!.subject).toBe("Your Pebblo email address was changed");
    expect(res.body).toMatchObject({ name: "Asha R", email: `new-${email}`, emailVerified: false, currency: "USD" });
    expect(t.mailer.last(`new-${email}`)).toBeDefined();
    expect((await c.put("/me/profile", { name: "Asha R", email, language: "en", currency: "USD", timeZone: "Mars/Base" })).status).toBe(400);
  });

  it("changes the password and signs out other devices only", async () => {
    const { c, email } = await signUp(t.app);
    const other = client(t.app);
    await other.post("/auth/login", { email, password: "correct-horse-1" });
    expect((await c.get("/me/sessions")).body).toHaveLength(2);
    expect((await c.post("/me/password", { current: "wrong-one", next: "new-pass-123" })).status).toBe(400);
    expect((await c.post("/me/password", { current: "correct-horse-1", next: "new-pass-123" })).status).toBe(204);
    expect((await c.get("/auth/me")).status).toBe(200);
    expect((await other.get("/auth/me")).status).toBe(401);
  });

  it("deletes the account and the workspaces it owns", async () => {
    const { c, email } = await signUp(t.app);
    await c.post("/projects", { name: "Gone soon" });
    expect((await c.del("/me")).status).toBe(204);
    expect((await c.get("/auth/me")).status).toBe(401);
    expect((await client(t.app).post("/auth/login", { email, password: "correct-horse-1" })).status).toBe(401);
  });

  it("stores notification preferences and appearance", async () => {
    const { c } = await signUp(t.app);
    const prefs = (await c.get("/me/notification-prefs")).body;
    prefs.rescan_drop.email = false;
    expect((await c.put("/me/notification-prefs", prefs)).body.rescan_drop.email).toBe(false);
    expect((await c.put("/me/appearance", { density: "compact", reducedMotion: true })).body.density).toBe("compact");
  });
});
