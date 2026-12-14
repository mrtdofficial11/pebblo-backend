import { describe, expect, it } from "vitest";
import { categoryScores, runChecks, scoreOf } from "../src/modules/scans/engine/index.ts";
import { redact } from "../src/modules/scans/engine/helpers.ts";
import { cleanApp, leakyApp } from "./fixtures/projects.ts";

describe("Launch Check rules", () => {
  it("finds the common mistakes in a leaky app, with file and line", async () => {
    const found = await runChecks({ files: leakyApp, platform: "web" });
    const keys = new Set(found.map((f) => f.ruleKey));
    for (const k of [
      "secret-in-code",
      "env-file-committed",
      "service-role-in-browser",
      "rls-off",
      "open-policy",
      "admin-check-in-browser",
      "token-in-localstorage",
      "webhook-unverified",
      "price-from-client",
      "no-csp",
      "mixed-content",
      "unsafe-html",
      "no-rate-limit",
      "vulnerable-package",
      "no-lockfile",
      "localhost-url",
      "no-viewport",
      "no-title",
      "img-alt",
    ]) expect(keys, k).toContain(k);

    const rls = found.find((f) => f.ruleKey === "rls-off")!;
    expect(rls).toMatchObject({ severity: "critical", title: "Row-level security is off on table 'orders'", file: "supabase/schema.sql", line: 1 });
    expect(found.filter((f) => f.ruleKey === "rls-off")).toHaveLength(1); // profiles has RLS on

    const pkgs = found.filter((f) => f.ruleKey === "vulnerable-package").map((f) => [f.title, f.severity]);
    expect(pkgs).toEqual(expect.arrayContaining([["next has a known security bug", "critical"], ["lodash has a known security bug", "high"]]));
    expect(found.find((f) => f.ruleKey === "img-alt")!.title).toBe("2 images have no description");
  });

  it("never repeats a secret in its report", async () => {
    const found = await runChecks({ files: leakyApp, platform: "web" });
    const text = JSON.stringify(found);
    expect(text).not.toContain("Xy9TqLmN3pQr8sVw");
    expect(text).not.toContain("a".repeat(24));
    expect(text).not.toContain("abcdefghijklmnop");
    expect(redact('key_secret: "Xy9TqLmN3pQr8sVw"')).toContain("••••");
  });

  it("finds nothing in a clean app and gives it 100", async () => {
    const found = await runChecks({ files: cleanApp, platform: "web" });
    expect(found).toEqual([]);
    expect(scoreOf([])).toBe(100);
  });

  it("asks installable apps for a manifest", async () => {
    const found = await runChecks({ files: cleanApp, platform: "pwa" });
    expect(found.map((f) => f.ruleKey)).toEqual(["pwa-manifest"]);
  });

  it("gives the same fingerprint for the same problem after unrelated edits", async () => {
    const a = await runChecks({ files: leakyApp, platform: "web" });
    const shifted = leakyApp.map((f) => (f.path === "supabase/schema.sql" ? { ...f, content: `-- tables\n\n${f.content}` } : f));
    const b = await runChecks({ files: shifted, platform: "web" });
    const fp = (x: typeof a) => x.find((f) => f.ruleKey === "rls-off")!.fingerprint;
    expect(fp(b)).toBe(fp(a));
  });

  it("keeps a critical finding below launch-ready and scores categories", () => {
    const crit = [{ severity: "critical" as const, category: "secrets" as const, status: "open" as const }];
    expect(scoreOf(crit)).toBeLessThanOrEqual(84);
    expect(categoryScores(crit).secrets).toBe(55);
    expect(scoreOf([{ ...crit[0]!, status: "fixed" }])).toBe(100);
  });
});
