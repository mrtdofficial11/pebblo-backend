import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { restoreSite, suspendUser, takeDownSite, unsuspendUser } from "../src/modules/moderation/service.ts";
import { client, setup, signUp } from "./helpers.ts";

const page = (title: string) => `<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
const builder = (html: string) => ({ messages: [], files: [], html, versions: [{ id: "v1", summary: "First", at: new Date().toISOString(), author: "Asha", snapshot: {} }] });

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ env: { SITES_DOMAIN: "sites.test", SUPPORT_EMAIL: "help@pebblo.test" } })));
afterAll(() => t.close());

const visit = (host: string) => t.app.inject({ method: "GET", url: "/", headers: { host } });

async function published(name: string) {
  const s = await signUp(t.app, "Asha Rao");
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  await s.c.put(`/projects/${p.id}/builder`, builder(page("Glow Salon")));
  expect((await s.c.post(`/projects/${p.id}/publish`, { target: "subdomain", subdomain: name })).status).toBe(200);
  return { ...s, id: p.id as string, host: `${name}.sites.test` };
}

describe("taking down sites", () => {
  it("stops serving the site, blocks republishing, emails the owner, and can be undone", async () => {
    const s = await published("phish-bank");
    expect((await visit(s.host)).statusCode).toBe(200);

    await takeDownSite(t.app.ctx, `https://${s.host}/login`, "Pretends to be a bank to collect passwords.");
    const down = await visit(s.host);
    expect(down.statusCode).toBe(451);
    expect(down.body).toContain("taken down");
    expect(down.body).not.toContain("Glow Salon");

    const mail = t.mailer.last(s.email)!;
    expect(mail.subject).toBe("Glow Salon has been taken down");
    expect(mail.text).toContain("Pretends to be a bank");
    expect(mail.text).toContain("help@pebblo.test");

    const again = await s.c.post(`/projects/${s.id}/publish`, { target: "subdomain", subdomain: "phish-bank" });
    expect(again.status).toBe(403);
    expect(again.body.error.message).toContain("cannot be published again");

    await restoreSite(t.app.ctx, s.id);
    expect((await visit(s.host)).statusCode).toBe(200);
  });
});

describe("suspending accounts", () => {
  it("signs the person out, blocks sign-in, optionally takes down their sites, and can be undone", async () => {
    const s = await published("spam-shop");
    expect((await s.c.get("/auth/me")).status).toBe(200);

    const r = await suspendUser(t.app.ctx, s.email, "Spam.", { sites: true });
    expect(r.takenDown).toHaveLength(1);
    expect((await s.c.get("/auth/me")).status).toBe(401);
    expect((await visit(s.host)).statusCode).toBe(451);
    expect(t.mailer.last(s.email)!.subject).toBe("Your Pebblo account has been suspended");

    const c = client(t.app);
    const login = await c.post("/auth/login", { email: s.email, password: "correct-horse-1" });
    expect(login.status).toBe(403);
    expect(login.body.error.message).toContain("suspended");
    // A wrong password still says only that the password is wrong.
    expect((await c.post("/auth/login", { email: s.email, password: "wrong-pass-123" })).status).toBe(401);

    await unsuspendUser(t.app.ctx, s.email);
    expect((await c.post("/auth/login", { email: s.email, password: "correct-horse-1" })).status).toBe(200);
    // Sites stay down until restored by hand.
    expect((await visit(s.host)).statusCode).toBe(451);
  });
});
