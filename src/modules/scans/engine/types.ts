import type { Category, Severity } from "../../../db/schema/scans.ts";

export interface ScanFile {
  path: string;
  content: string;
}

export interface ScanContext {
  files: ScanFile[];
  platform: "web" | "pwa";
}

/** One place a rule matched. `key` identifies it across scans (with the rule and file). */
export interface Match {
  file?: string;
  line?: number;
  snippet?: string;
  /** What the problem is about, for titles: a table name, a package, a count. */
  subject?: string;
  key: string;
}

export interface Rule {
  key: string;
  /** Index into CHECK_GROUPS: the progress step this rule belongs to. */
  group: number;
  category: Category;
  severity: Severity | ((m: Match) => Severity);
  title: (m: Match) => string;
  explanation: string | ((m: Match) => string);
  why: string;
  howToFix: string | ((m: Match) => string);
  find: (ctx: ScanContext) => Match[];
}

export interface RawFinding {
  ruleKey: string;
  fingerprint: string;
  category: Category;
  severity: Severity;
  title: string;
  explanation: string;
  why: string;
  howToFix: string;
  file?: string;
  line?: number;
  snippet?: string;
}
