import type { Db } from "../../db/client.ts";
import { PdfPage, renderPdf, wrap } from "../../lib/pdf.ts";
import { badRequest } from "../../lib/errors.ts";
import { report } from "./service.ts";

type Report = Awaited<ReturnType<typeof report>>;
type Finding = Report["findings"][number];

const SEVERITY = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;
/** Darker grey for more serious findings, so the order reads in black-and-white print too. */
const SEVERITY_FILL = { critical: 0.15, high: 0.35, medium: 0.6, low: 0.8 } as const;
const CATEGORY: Record<string, string> = {
  secrets: "Secrets",
  database: "Database",
  login: "Login protection",
  payments: "Payments",
  headers: "Security headers",
  packages: "Packages",
  deploy: "Deploy",
  performance: "Performance",
  seo: "SEO",
  store: "Store readiness",
  abuse: "Rate limits and input",
};
const SOURCE: Record<string, string> = { built: "Built in Pebblo", github: "GitHub", gitlab: "GitLab", zip: "ZIP upload", lovable: "Lovable", bolt: "Bolt", replit: "Replit", v0: "v0", other: "Imported" };

const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }).format(new Date(iso));

const M = 50; // margin
const BOTTOM = 790; // last y used for content; the footer goes below

/** What the score means, in one line. */
function verdict(open: Finding[]) {
  const n = (s: Finding["severity"]) => open.filter((f) => f.severity === s).length;
  if (n("critical")) return `Not ready to launch: fix the ${n("critical")} critical problem${n("critical") > 1 ? "s" : ""} first. They can leak data or money.`;
  if (n("high")) return `Close: fix the ${n("high")} high-severity problem${n("high") > 1 ? "s" : ""} before launch.`;
  if (open.length) return "Ready to launch. The remaining problems are worth fixing soon.";
  return "Ready to launch. No open problems were found.";
}

/** A Launch Check report as an A4 PDF: score, categories, then every open finding with how to fix it. */
export function reportPdf(r: Report, opts: { generatedAt?: Date } = {}) {
  const { scan, findings } = r;
  if (scan.status !== "completed" || scan.score === undefined) throw badRequest("This Launch Check has not finished yet.");
  const open = findings.filter((f) => f.status === "open");
  const fixed = findings.filter((f) => f.status === "fixed");
  const ignored = findings.filter((f) => f.status === "ignored");

  const pages: PdfPage[] = [];
  let page = new PdfPage();
  pages.push(page);
  let y = M;
  const W = page.width - 2 * M;
  const newPage = () => {
    page = new PdfPage();
    pages.push(page);
    y = M;
    page.text(M, y, `${scan.projectName} · Launch Check`, { size: 8, gray: 0.45 });
    y += 22;
  };
  /** Starts a new page unless `h` points still fit. */
  const room = (h: number) => y + h > BOTTOM && newPage();
  const para = (s: string, o: { size?: number; bold?: boolean; gray?: number; indent?: number } = {}) => {
    const size = o.size ?? 9.5;
    const x = M + (o.indent ?? 0);
    for (const line of wrap(s, W - (o.indent ?? 0), size, o.bold)) {
      room(size * 1.4);
      page.text(x, y, line, { size, bold: o.bold, gray: o.gray });
      y += size * 1.4;
    }
  };
  const heading = (s: string) => {
    room(40);
    y += 10;
    page.text(M, y, s, { size: 13, bold: true });
    y += 8;
    page.line(M, y, M + W, y);
    y += 16;
  };

  // Header
  page.text(M, y, "Pebblo", { size: 10, bold: true, gray: 0.35 });
  page.text(M + W, y, "LAUNCH CHECK REPORT", { size: 9, bold: true, gray: 0.35, align: "right" });
  y += 36;
  for (const line of wrap(scan.projectName, W - 140, 20, true)) {
    page.text(M, y, line, { size: 20, bold: true });
    y += 24;
  }
  page.text(M, y, `${SOURCE[scan.source] ?? scan.source} · checked ${day(scan.startedAt)} IST${scan.durationSec ? ` · took ${scan.durationSec} s` : ""}`, { size: 9, gray: 0.4 });
  // Score box, top right
  page.rect(M + W - 110, M + 20, 110, 70, { fill: 0.93 });
  page.text(M + W - 55, M + 62, String(scan.score), { size: 32, bold: true, align: "center" });
  page.text(M + W - 55, M + 80, "out of 100", { size: 8, gray: 0.4, align: "center" });
  y = Math.max(y + 24, M + 110);

  para(verdict(open), { size: 11, bold: true });
  y += 6;
  const counts = (["critical", "high", "medium", "low"] as const).map((s) => `${open.filter((f) => f.severity === s).length} ${SEVERITY[s].toLowerCase()}`).join(" · ");
  para(`Open problems: ${counts}.${fixed.length ? ` Fixed: ${fixed.length}.` : ""}${ignored.length ? ` Ignored: ${ignored.length}.` : ""}`, { gray: 0.25 });

  // Category scores, two columns
  if (scan.categoryScores) {
    heading("Scores by category");
    const entries = Object.entries(scan.categoryScores);
    const colW = (W - 20) / 2;
    entries.forEach(([k, v], i) => {
      const col = i % 2;
      if (col === 0) room(18);
      const x = M + col * (colW + 20);
      page.text(x, y, CATEGORY[k] ?? k, { size: 9.5 });
      page.rect(x + colW - 120, y - 7, 90, 6, { fill: 0.9 });
      page.rect(x + colW - 120, y - 7, (90 * Math.max(0, Math.min(100, v))) / 100, 6, { fill: v >= 80 ? 0.45 : v >= 50 ? 0.3 : 0.1 });
      page.text(x + colW, y, String(v), { size: 9.5, bold: true, align: "right" });
      if (col === 1 || i === entries.length - 1) y += 18;
    });
  }

  // Open findings in full
  heading(open.length ? `Problems to fix (${open.length})` : "Problems to fix");
  if (!open.length) para("None. Nice work.", { gray: 0.35 });
  open.forEach((f, i) => {
    room(70);
    const label = SEVERITY[f.severity].toUpperCase();
    page.rect(M, y - 9, 58, 13, { fill: SEVERITY_FILL[f.severity] });
    page.text(M + 29, y, label, { size: 7, bold: true, gray: f.severity === "low" || f.severity === "medium" ? 0 : 1, align: "center" });
    page.text(M + 66, y, `${CATEGORY[f.category] ?? f.category}`, { size: 8, gray: 0.45 });
    y += 16;
    para(`${i + 1}. ${f.title}`, { size: 11, bold: true });
    if (f.file) para(`${f.file}${f.line ? `, line ${f.line}` : ""}`, { size: 8.5, gray: 0.45 });
    y += 3;
    para("What is wrong", { size: 8.5, bold: true, gray: 0.35 });
    para(f.explanation);
    y += 3;
    para("Why it matters", { size: 8.5, bold: true, gray: 0.35 });
    para(f.why);
    y += 3;
    para("How to fix it", { size: 8.5, bold: true, gray: 0.35 });
    para(f.howToFix);
    y += 14;
  });

  if (fixed.length) {
    heading(`Fixed (${fixed.length})`);
    for (const f of fixed) para(`${SEVERITY[f.severity]} · ${f.title}`, { gray: 0.25 });
  }
  if (ignored.length) {
    heading(`Ignored (${ignored.length})`);
    for (const f of ignored) para(`${SEVERITY[f.severity]} · ${f.title}${f.ignoreReason ? ` (reason: ${f.ignoreReason})` : ""}`, { gray: 0.25 });
  }

  y += 10;
  para("This report covers the code Pebblo checked at the time above. Code snippets are left out so the file is safe to share. A good score does not guarantee there are no problems.", { size: 8, gray: 0.45 });

  // Footers, now that the page count is known
  const generated = opts.generatedAt ?? new Date();
  pages.forEach((p, i) => {
    p.line(M, 806, M + W, 806, { gray: 0.85 });
    p.text(M, 820, `Made ${day(generated.toISOString())} IST · report ${scan.id}`, { size: 7.5, gray: 0.5 });
    p.text(M + W, 820, `Page ${i + 1} of ${pages.length}`, { size: 7.5, gray: 0.5, align: "right" });
  });

  return renderPdf(pages, { title: `Launch Check: ${scan.projectName}`, author: "Pebblo" });
}

export function reportFileName(projectName: string, startedAt: string) {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
  return `launch-check-${slug}-${startedAt.slice(0, 10)}.pdf`;
}

export async function loadReportPdf(db: Db, workspaceId: string, scanId: string) {
  const r = await report(db, workspaceId, scanId);
  return { pdf: reportPdf(r), fileName: reportFileName(r.scan.projectName, r.scan.startedAt) };
}
