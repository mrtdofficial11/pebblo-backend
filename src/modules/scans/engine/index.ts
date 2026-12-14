import { createHash } from "node:crypto";
import type { Category, Severity } from "../../../db/schema/scans.ts";
import { readinessRules } from "./rules-readiness.ts";
import { securityRules } from "./rules-security.ts";
import type { RawFinding, Rule, ScanContext } from "./types.ts";

export type { RawFinding, ScanFile } from "./types.ts";

/** The progress steps shown while a scan runs (same order as the frontend). */
export const CHECK_GROUPS = [
  "Secrets",
  "Database rules",
  "Login protection",
  "Payments",
  "Security headers",
  "Rate limits and input",
  "Packages",
  "Deploy and store readiness",
] as const;

export const RULES: Rule[] = [...securityRules, ...readinessRules];

/** Points a finding is worth when it is fixed or ignored (same as the frontend). */
export const severityPoints: Record<Severity, number> = { critical: 8, high: 5, medium: 3, low: 1 };

/** Runs every rule, one group at a time, calling `onGroup` after each so progress can be shown. */
export async function runChecks(ctx: ScanContext, onGroup?: (done: number, found: number) => Promise<void> | void): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const seen = new Set<string>();
  for (let g = 0; g < CHECK_GROUPS.length; g++) {
    for (const rule of RULES.filter((r) => r.group === g)) {
      for (const m of rule.find(ctx).slice(0, 20)) {
        const fingerprint = createHash("sha256").update(`${rule.key}|${m.file ?? ""}|${m.key}`).digest("hex").slice(0, 12);
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        const text = <T>(v: T | ((x: typeof m) => T)) => (typeof v === "function" ? (v as (x: typeof m) => T)(m) : v);
        out.push({
          ruleKey: rule.key,
          fingerprint,
          category: rule.category,
          severity: text(rule.severity),
          title: rule.title(m),
          explanation: text(rule.explanation),
          why: rule.why,
          howToFix: text(rule.howToFix),
          ...(m.file ? { file: m.file } : {}),
          ...(m.line ? { line: m.line } : {}),
          ...(m.snippet ? { snippet: m.snippet } : {}),
        });
      }
    }
    await onGroup?.(g + 1, out.length);
  }
  return out;
}

type Scored = { severity: Severity; category: Category; status: "open" | "fixed" | "ignored" };

export function countOpen(findings: Scored[]): Record<Severity, number> {
  const c = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) if (f.status === "open") c[f.severity]++;
  return c;
}

/** 100 minus points for open findings; an open critical keeps the score below "launch-ready" (85). */
export function scoreOf(findings: Scored[]): number {
  const open = findings.filter((f) => f.status === "open");
  let score = 100 - open.reduce((sum, f) => sum + severityPoints[f.severity] * 1.4, 0);
  if (open.some((f) => f.severity === "critical")) score = Math.min(score, 84);
  return Math.round(Math.max(0, Math.min(100, score)));
}

export function categoryScores(findings: Scored[]): Record<Category, number> {
  const cats: Category[] = ["secrets", "database", "login", "payments", "headers", "packages", "deploy", "performance", "seo", "store", "abuse"];
  const penalty: Record<Severity, number> = { critical: 45, high: 25, medium: 15, low: 8 };
  const out = Object.fromEntries(cats.map((c) => [c, 100])) as Record<Category, number>;
  for (const f of findings) if (f.status === "open") out[f.category] = Math.max(15, out[f.category] - penalty[f.severity]);
  return out;
}
