import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PREFIX } from "../src/app.ts";
import type { AiEvent } from "../src/modules/builder/ai/types.ts";
import { creditsForUsage, creditsToReserve } from "../src/modules/builder/service.ts";
import { ORIGIN, setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ env: { AI_TOKENS_PER_CREDIT: "10000", AI_OUTPUT_WEIGHT: "5" } })));
afterAll(() => t.close());

const rates = { AI_TOKENS_PER_CREDIT: 10_000, AI_OUTPUT_WEIGHT: 5 };

/** Makes the AI report this many tokens for its next replies. */
function aiUsing(inputTokens: number, outputTokens: number) {
  const ai = t.app.ctx.ai as { reply: (...a: unknown[]) => AsyncIterable<AiEvent> };
  ai.reply = async function* () {
    yield { type: "text", chunk: "Done." };
    yield { type: "result", result: { text: "Done.", edits: { "index.html": "<h1>New</h1>" }, summary: "Edit", suggestions: [], model: "fake", usage: { inputTokens, outputTokens } } };
  };
}

async function ask(cookie: string, projectId: string, files = [{ path: "index.html", content: "<h1>Hi</h1>", language: "html" }]) {
  const r = await t.app.inject({ method: "POST", url: `${API_PREFIX}/projects/${projectId}/messages`, headers: { origin: ORIGIN, cookie }, payload: { text: "Add a contact section", mode: "build", files, currency: "INR" } });
  const done = r.body.split("\n\n").find((b) => b.startsWith("event: done"));
  return { status: r.statusCode, done: done ? JSON.parse(/^data: (.+)$/m.exec(done)![1]!) : null };
}

async function project(plan: "starter" | "free" = "starter") {
  const s = await signUp(t.app);
  if (plan !== "free") await s.c.post("/billing/subscription/change", { plan, cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon" })).body;
  return { ...s, projectId: p.id as string, used: async () => (await s.c.get("/billing/usage")).body.credits.used as number };
}

describe("credits follow AI usage", () => {
  it("works out credits from tokens, with a minimum", () => {
    expect(creditsForUsage("x", "plan", { inputTokens: 100, outputTokens: 10 }, rates)).toBe(1);
    expect(creditsForUsage("x", "build", { inputTokens: 100, outputTokens: 10 }, rates)).toBe(2);
    // 100k in + 20k out × 5 = 200k weighted = 20 credits.
    expect(creditsForUsage("x", "build", { inputTokens: 100_000, outputTokens: 20_000 }, rates)).toBe(20);
    expect(creditsForUsage("x", "build", undefined, rates)).toBe(2);
    // A 400 KB project needs ~10 credits up front just to be read.
    expect(creditsToReserve("x", "build", 399_000, rates)).toBe(10);
    expect(creditsToReserve("x", "build", 1_000, rates)).toBe(2);
  });

  it("a big reply costs more than the minimum", async () => {
    const p = await project();
    aiUsing(60_000, 12_000); // 120k weighted = 12 credits
    const r = await ask(p.c.cookie(), p.projectId);
    expect(r.done.reply.credits).toBe(12);
    expect(await p.used()).toBe(12);
  });

  it("a small reply gives back what was taken up front for a large project", async () => {
    const p = await project();
    aiUsing(1_000, 200);
    const big = [{ path: "app.js", content: "x".repeat(200_000), language: "js" }]; // 5 credits up front
    const r = await ask(p.c.cookie(), p.projectId, big);
    expect(r.done.reply.credits).toBe(2);
    expect(await p.used()).toBe(2);
  });

  it("charges no more than is left, and refuses up front when the project alone costs too much", async () => {
    const p = await project("free"); // 10 credits
    aiUsing(200_000, 50_000); // would be 45 credits
    const r = await ask(p.c.cookie(), p.projectId);
    expect(r.done.reply.credits).toBe(10);
    expect(await p.used()).toBe(10);

    const q = await project("free");
    const huge = [{ path: "app.js", content: "x".repeat(800_000), language: "js" }]; // 20 credits up front
    expect((await ask(q.c.cookie(), q.projectId, huge)).status).toBe(402);
    expect(await q.used()).toBe(0);
  });
});
