import { inflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { API_PREFIX } from "../src/app.ts";
import { builderStates, invoices, paymentMethods, projects, users, workspaces } from "../src/db/schema/index.ts";
import { client, setup, signUp } from "./helpers.ts";

type T = Awaited<ReturnType<typeof setup>>;
type S = Awaited<ReturnType<typeof signUp>>;
const PASSWORD = "correct-horse-1";

/** Reads the entries of a ZIP made by src/lib/zip.ts (local headers, stored or deflated). */
function unzip(buf: Buffer) {
  const out = new Map<string, string>();
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const name = buf.subarray(i + 30, i + 30 + nameLen).toString("utf8");
    const body = buf.subarray(i + 30 + nameLen, i + 30 + nameLen + size);
    out.set(name, (method === 8 ? inflateRawSync(body) : body).toString("utf8"));
    i += 30 + nameLen + size;
  }
  return out;
}

async function onProWithAutopay(s: S) {
  const order = (await s.c.post("/billing/orders", { kind: "plan", plan: "pro", cycle: "monthly", currency: "INR" })).body;
  await s.c.post(`/billing/orders/${order.id}/confirm`, { method: "upi", upiId: "asha@okhdfc" });
  const started = (await s.c.post("/billing/autopay", { kind: "card" })).body;
  await s.c.post(`/billing/autopay/${started.id}/confirm`, {});
}

/** Owner A with a member B (admin), and a project with code. */
async function team(t: T) {
  const a = await signUp(t.app, "Asha Rao");
  const b = await signUp(t.app, "Bala Iyer");
  const ws = a.user.workspaceId as string;
  await onProWithAutopay(a); // Free has one seat
  expect((await a.c.post("/workspace/invites", { email: b.email, role: "admin" })).status).toBe(201);
  const bc = client(t.app);
  await bc.post("/auth/login", { email: b.email, password: PASSWORD });
  bc.useWorkspace(ws);
  await t.db.insert(projects).values({ id: `prj_${ws}`, workspaceId: ws, name: "Salon Booking!", createdBy: a.user.id });
  await t.db.insert(builderStates).values({ projectId: `prj_${ws}`, state: { files: [{ path: "src/App.tsx", content: "export default 1;" }, { path: "../../etc/passwd", content: "nope" }] } });
  return { a, b, bc, ws };
}

describe("deleting a workspace", () => {
  let t: T;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  it("only the owner, with the exact name; renewal stopped, invoices kept, members told, a fresh workspace made", async () => {
    const { a, b, bc, ws } = await team(t);
    const name = (await a.c.get("/workspace")).body.name as string;

    expect((await bc.del("/workspace", { confirm: name })).status).toBe(403);
    expect((await a.c.del("/workspace", { confirm: "something else" })).status).toBe(400);
    const res = await a.c.del("/workspace", { confirm: ` ${name.toUpperCase()} ` });
    expect(res.status).toBe(200);
    expect(res.body.workspaceId).not.toBe(ws);

    expect(await t.db.select().from(workspaces).where(eq(workspaces.id, ws))).toHaveLength(0);
    expect(await t.db.select().from(projects).where(eq(projects.workspaceId, ws))).toHaveLength(0);
    const kept = await t.db.select().from(invoices).where(eq(invoices.paymentId, (await t.db.select().from(invoices)).find((i) => i.billedTo?.workspace === name)?.paymentId ?? "none"));
    expect(kept).toHaveLength(1);
    expect(kept[0]!.workspaceId).toBeNull();
    // The saved card was revoked before the rows went (rows cascade away with the workspace).
    expect(await t.db.select().from(paymentMethods).where(eq(paymentMethods.workspaceId, ws))).toHaveLength(0);
    expect(t.mailer.sent.some((m) => m.to === b.email && m.subject === `The workspace ${name} was deleted`)).toBe(true);
    expect(t.mailer.sent.some((m) => m.to === a.email && m.subject.includes("was deleted"))).toBe(false);

    // A lands in a new, empty Free workspace; B keeps their own.
    a.c.useWorkspace(res.body.workspaceId);
    expect((await a.c.get("/auth/me")).body.user).toMatchObject({ workspaceId: res.body.workspaceId, plan: "free" });
    expect((await b.c.get("/auth/me")).status).toBe(200);
  });

  it("deleting the account deletes owned workspaces without leaving an empty one behind", async () => {
    const a = await signUp(t.app);
    const before = (await t.db.select().from(workspaces)).length;
    expect((await a.c.del("/me")).status).toBe(204);
    expect((await t.db.select().from(workspaces)).length).toBe(before - 1);
    expect(await t.db.select().from(users).where(eq(users.email, a.email))).toHaveLength(0);
  });
});

describe("exporting data", () => {
  let t: T;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());
  const download = async (c: ReturnType<typeof client>, ws: string) =>
    t.app.inject({ method: "GET", url: `${API_PREFIX}/me/export`, headers: { cookie: c.cookie(), "x-workspace-id": ws } });

  it("a ZIP with the account, the workspace, project code and invoices, and no secrets", async () => {
    const { a, bc, ws } = await team(t);
    const res = await download(a.c, ws);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="pebblo-export-\d{4}-\d{2}-\d{2}\.zip"$/);
    const files = unzip(res.rawPayload);
    expect([...files.keys()]).toEqual(expect.arrayContaining(["README.txt", "account/profile.json", "account/sign-ins.json", "workspace/workspace.json", "projects/salon-booking/project.json", "projects/salon-booking/code/src/App.tsx", "billing/invoices.json"]));
    expect(files.get("projects/salon-booking/code/src/App.tsx")).toBe("export default 1;");
    expect([...files.keys()].some((k) => k.includes(".."))).toBe(false);
    expect([...files.keys()].some((k) => k.startsWith("billing/invoices/") && k.endsWith(".pdf"))).toBe(true);
    expect(JSON.parse(files.get("account/profile.json")!)).toMatchObject({ email: a.email, twoFactor: false });
    const all = [...files.values()].join("\n");
    expect(all).not.toMatch(/passwordHash|tokenHash|argon2|totp|cust_|token_/i);

    // An admin gets billing too; the workspace's members are listed.
    const asAdmin = unzip((await download(bc, ws)).rawPayload);
    expect(asAdmin.has("billing/invoices.json")).toBe(true);
    expect(JSON.parse(asAdmin.get("workspace/workspace.json")!).members).toHaveLength(2);
  });

  it("viewers and editors get everything but billing", async () => {
    const a = await signUp(t.app);
    const v = await signUp(t.app);
    const ws = a.user.workspaceId as string;
    await onProWithAutopay(a);
    expect((await a.c.post("/workspace/invites", { email: v.email, role: "viewer" })).status).toBe(201);
    const vc = client(t.app);
    await vc.post("/auth/login", { email: v.email, password: PASSWORD });
    const files = unzip((await download(vc, ws)).rawPayload);
    expect(files.has("account/profile.json")).toBe(true);
    expect([...files.keys()].some((k) => k.startsWith("billing/"))).toBe(false);
    expect(files.get("README.txt")).toContain("billing needs the owner or admin role");
  });
});
