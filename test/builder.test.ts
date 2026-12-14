import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PREFIX } from "../src/app.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

const state = (text = "hello") => ({
  messages: [{ id: "m1", role: "assistant", text, mode: "build", createdAt: new Date().toISOString() }],
  files: [{ path: "index.html", content: "<h1>Hi</h1>", language: "html" }],
  html: "<h1>Hi</h1>",
  versions: [],
  currentVersionId: "v1",
  logs: [],
  share: { publicLink: false, invites: [] },
  credits: 0,
});

/** Parses a server-sent events body into [event, data] pairs. */
function events(body: string) {
  return body
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return [event, data ? JSON.parse(data) : undefined] as const;
    });
}

async function ask(cookie: string, projectId: string, body: object) {
  return t.app.inject({ method: "POST", url: `${API_PREFIX}/projects/${projectId}/messages`, headers: { origin: ORIGIN, cookie }, payload: body });
}

async function newProject() {
  const s = await signUp(t.app);
  await s.c.post("/billing/subscription/change", { plan: "starter", cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  return { ...s, projectId: p.id as string };
}

describe("builder workspace", () => {
  it("saves and loads the builder document; viewers cannot save", async () => {
    const { c, projectId } = await newProject();
    expect((await c.get(`/projects/${projectId}/builder`)).status).toBe(404);
    expect((await c.put(`/projects/${projectId}/builder`, state("first"))).status).toBe(204);
    expect((await c.put(`/projects/${projectId}/builder`, state("second"))).status).toBe(204);
    expect((await c.get(`/projects/${projectId}/builder`)).body.messages[0].text).toBe("second");
    expect((await c.put(`/projects/${projectId}/builder`, { messages: "nope" })).status).toBe(400);
  });

  it("keeps each workspace's builder private", async () => {
    const a = await newProject();
    const b = await signUp(t.app);
    await a.c.put(`/projects/${a.projectId}/builder`, state());
    expect((await b.c.get(`/projects/${a.projectId}/builder`)).status).toBe(404);
    expect((await b.c.put(`/projects/${a.projectId}/builder`, state("taken"))).status).toBe(404);
  });
});

describe("AI replies", () => {
  it("streams a build reply with file edits and charges credits once", async () => {
    const { c, projectId } = await newProject();
    const res = await ask(c.cookie(), projectId, { text: "Add a contact form", mode: "build", files: [{ path: "index.html", content: "<h1>Hi</h1>" }], currency: "INR" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const ev = events(res.body);
    expect(ev.filter(([e]) => e === "text").map(([, d]) => d.chunk).join("")).toBe("I added a contact section to your home page.");
    const done = ev.find(([e]) => e === "done")![1];
    expect(done.reply).toMatchObject({ credits: 2, summary: "Added a contact section", suggestions: ["Add a map", "Add WhatsApp chat"] });
    expect(Object.keys(done.reply.edits)).toEqual(["index.html", "src/Contact.tsx"]);
    expect(done.reply.steps).toEqual(["Read your project", "Writing the changes", "Updated index.html", "Created src/Contact.tsx"]);
    expect(done.reply.previewHtml).toContain("Glow Salon");
    expect((await c.get("/billing/usage")).body.credits.used).toBe(2);
  });

  it("charges 1 credit for a plan and changes nothing", async () => {
    const { c, projectId } = await newProject();
    const done = events((await ask(c.cookie(), projectId, { text: "Add bookings", mode: "plan", files: [], currency: "USD" })).body).find(([e]) => e === "done")![1];
    expect(done.reply.edits).toEqual({});
    expect(done.reply.credits).toBe(1);
    expect((await c.get("/billing/usage")).body.credits.used).toBe(1);
  });

  it("refunds the credits when the AI fails", async () => {
    const { c, projectId } = await newProject();
    const ev = events((await ask(c.cookie(), projectId, { text: "please fail", mode: "build", files: [], currency: "INR" })).body);
    expect(ev.at(-1)).toEqual(["error", { code: "unavailable", message: "The AI service did not respond. No credits were used." }]);
    expect((await c.get("/billing/usage")).body.credits.used).toBe(0);
  });

  it("refuses before streaming when credits run out, and for viewers", async () => {
    const { c, projectId } = await newProject();
    await c.put("/billing/spend-controls", { monthlyCap: 1, alertAt: null, confirmFrom: null });
    const res = await ask(c.cookie(), projectId, { text: "Add a gallery", mode: "build", files: [], currency: "INR" });
    expect(res.statusCode).toBe(402);
    expect(res.json().error.code).toBe("limit_reached");
    expect((await ask("", projectId, { text: "x", mode: "plan", files: [], currency: "INR" })).statusCode).toBe(401);
  });

  it("rejects oversized projects without charging", async () => {
    const { c, projectId } = await newProject();
    const big = "x".repeat(800_000);
    const res = await ask(c.cookie(), projectId, { text: "Hi", mode: "build", files: [{ path: "a.txt", content: big }, { path: "b.txt", content: big }], currency: "INR" });
    expect(res.statusCode).toBe(400);
    expect((await c.get("/billing/usage")).body.credits.used).toBe(0);
  });

  it("does not let another workspace use the AI on a project", async () => {
    const a = await newProject();
    const b = await signUp(t.app);
    expect((await ask(b.c.cookie(), a.projectId, { text: "hi", mode: "plan", files: [], currency: "INR" })).statusCode).toBe(404);
  });
});
