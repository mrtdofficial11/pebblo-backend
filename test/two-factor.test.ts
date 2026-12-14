import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { users } from "../src/db/schema/index.ts";
import { base32, fromBase32, matchTotp, stepAt, totpCode } from "../src/lib/totp.ts";
import { client, setup, signUp } from "./helpers.ts";

const PASSWORD = "correct-horse-1";
const codeNow = (secret: string, offsetSteps = 0) => totpCode(secret, stepAt(Date.now()) + offsetSteps);

describe("authenticator codes", () => {
  it("match the RFC 6238 test vector", () => {
    // RFC 6238 appendix B, SHA-1, secret "12345678901234567890", T = 59 s → 94287082 (last 6 digits).
    const secret = base32(Buffer.from("12345678901234567890"));
    expect(fromBase32(secret).toString()).toBe("12345678901234567890");
    expect(totpCode(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totpCode(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(matchTotp(secret, "287082", 59_000)).toBe(1);
    expect(matchTotp(secret, "287082", 59_000, 1)).toBeNull(); // already used
    expect(matchTotp(secret, "287082", 200_000)).toBeNull(); // too old
  });
});

describe("two-factor sign-in", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => (t = await setup()));
  afterAll(() => t.close());

  async function turnOn() {
    const s = await signUp(t.app);
    expect((await s.c.post("/me/two-factor/setup", { password: "wrong-password" })).status).toBe(400);
    const setupRes = await s.c.post("/me/two-factor/setup", { password: PASSWORD });
    expect(setupRes.status).toBe(200);
    const { secret, otpauthUrl } = setupRes.body;
    expect(otpauthUrl).toContain(`secret=${secret}`);
    expect(otpauthUrl).toContain("issuer=Pebblo");
    expect((await s.c.post("/me/two-factor/enable", { code: "123456" === codeNow(secret) ? "654321" : "123456" })).status).toBe(400);
    const on = await s.c.post("/me/two-factor/enable", { code: codeNow(secret) });
    expect(on.status).toBe(200);
    expect(on.body.recoveryCodes).toHaveLength(10);
    return { ...s, secret, recovery: on.body.recoveryCodes as string[] };
  }

  async function passwordStep(email: string) {
    const c = client(t.app);
    const res = await c.post("/auth/login", { email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user).toBeUndefined();
    expect(c.signedIn()).toBe(false);
    return { c, challenge: res.body.twoFactor.challenge as string };
  }

  it("turning it on stores the secret sealed, signs out other devices and emails the owner", async () => {
    const s = await signUp(t.app);
    const other = client(t.app);
    await other.post("/auth/login", { email: s.email, password: PASSWORD });
    const { secret } = (await s.c.post("/me/two-factor/setup", { password: PASSWORD })).body;
    await s.c.post("/me/two-factor/enable", { code: codeNow(secret) });
    const [row] = await t.db.select().from(users).where(eq(users.email, s.email));
    expect(row!.totpSecret).toBeTruthy();
    expect(row!.totpSecret).not.toContain(secret);
    expect((await other.get("/auth/me")).status).toBe(401);
    expect((await s.c.get("/auth/me")).status).toBe(200);
    expect((await s.c.get("/me/two-factor")).body).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect(t.mailer.sent.some((m) => m.to === s.email && m.subject.startsWith("Two-factor sign-in is on"))).toBe(true);
  });

  it("the password alone no longer signs in; the code step does, once per code", async () => {
    const s = await turnOn();
    const { c, challenge } = await passwordStep(s.email);
    // The code that turned it on was used up, so take the next one (one step of clock drift is allowed).
    const code = codeNow(s.secret, 1);
    const ok = await c.post("/auth/login/two-factor", { challenge, code });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe(s.email);
    expect(c.signedIn()).toBe(true);

    // The same code cannot be used again, even on a fresh challenge.
    const again = await passwordStep(s.email);
    expect((await again.c.post("/auth/login/two-factor", { challenge: again.challenge, code })).status).toBe(401);
    // A changed or made-up challenge does not work.
    expect((await again.c.post("/auth/login/two-factor", { challenge: `${again.challenge}x`, code: codeNow(s.secret, -1) })).status).toBe(401);
  });

  it("a recovery code works once and emails a warning", async () => {
    const s = await turnOn();
    const { c, challenge } = await passwordStep(s.email);
    const res = await c.post("/auth/login/two-factor", { challenge, code: s.recovery[0]!.toUpperCase() });
    expect(res.status).toBe(200);
    expect(t.mailer.sent.some((m) => m.to === s.email && m.subject.startsWith("A recovery code was used") && m.text.includes("9 of your codes"))).toBe(true);
    const second = await passwordStep(s.email);
    expect((await second.c.post("/auth/login/two-factor", { challenge: second.challenge, code: s.recovery[0] })).status).toBe(401);
  });

  it("five wrong codes lock the code step for 15 minutes", async () => {
    const s = await turnOn();
    const { c, challenge } = await passwordStep(s.email);
    for (let i = 0; i < 5; i++) expect((await c.post("/auth/login/two-factor", { challenge, code: "000000" })).status).toBe(401);
    expect((await c.post("/auth/login/two-factor", { challenge, code: codeNow(s.secret) })).status).toBe(429);
  });

  it("challenges expire after 5 minutes and die when the password changes", async () => {
    const s = await turnOn();
    const { c, challenge } = await passwordStep(s.email);
    vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
    try {
      expect((await c.post("/auth/login/two-factor", { challenge, code: codeNow(s.secret) })).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
    const fresh = await passwordStep(s.email);
    await s.c.post("/me/password", { current: PASSWORD, next: "another-horse-2" });
    expect((await fresh.c.post("/auth/login/two-factor", { challenge: fresh.challenge, code: codeNow(s.secret, 1) })).status).toBe(401);
  });

  it("turning it off and renewing recovery codes need a code", async () => {
    const s = await turnOn();
    expect((await s.c.post("/me/two-factor/recovery-codes", { code: "000000" })).status).toBe(400);
    const renewed = await s.c.post("/me/two-factor/recovery-codes", { code: s.recovery[1] });
    expect(renewed.body.recoveryCodes).toHaveLength(10);
    expect(renewed.body.recoveryCodes).not.toContain(s.recovery[2]);
    expect((await s.c.post("/me/two-factor/disable", { code: s.recovery[2] })).status).toBe(400); // old set is gone
    expect((await s.c.post("/me/two-factor/disable", { code: codeNow(s.secret) })).status).toBe(400); // used to turn it on
    expect((await s.c.post("/me/two-factor/disable", { code: codeNow(s.secret, 1) })).status).toBe(204);
    expect((await s.c.get("/me/two-factor")).body).toMatchObject({ enabled: false, recoveryCodesLeft: 0 });
    const plain = client(t.app);
    expect((await plain.post("/auth/login", { email: s.email, password: PASSWORD })).body.user.email).toBe(s.email);
  });
});
