import { afterAll, beforeAll, expect, it } from "vitest";
import { client, setup } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup({ rateLimit: true })));
afterAll(() => t.close());

it("limits password guessing to 10 tries a minute", async () => {
  const c = client(t.app);
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await c.post("/auth/login", { email: "x@example.com", password: "wrong-pass" })).status);
  expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
  expect(statuses[10]).toBe(429);
});
