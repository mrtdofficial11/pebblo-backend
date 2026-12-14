import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_PREFIX } from "../src/app.ts";
import { reportFileName, reportPdf } from "../src/modules/scans/report-pdf.ts";
import { whenIdle } from "../src/modules/scans/service.ts";
import { leakyApp } from "./fixtures/projects.ts";
import { setup, signUp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => (t = await setup()));
afterAll(() => t.close());

async function finishedScan() {
  const s = await signUp(t.app);
  await s.c.post("/billing/subscription/change", { plan: "pro", cycle: "monthly", currency: "INR" });
  const p = (await s.c.post("/projects", { name: "Glow Salon (Pune)" })).body;
  await s.c.put(`/projects/${p.id}/builder`, { messages: [], files: leakyApp.map((f) => ({ ...f, language: "text" })), html: "", versions: [] });
  const started = (await s.c.post(`/projects/${p.id}/scans`)).body;
  await whenIdle();
  return { ...s, report: (await s.c.get(`/scans/${started.id}`)).body };
}

const pdfOf = (cookie: string, id: string) => t.app.inject({ method: "GET", url: `${API_PREFIX}/scans/${id}/pdf`, headers: { cookie } });
/** The text drawn in a PDF made by src/lib/pdf.ts (strings inside Tj, unescaped). */
const textOf = (pdf: Buffer) => [...pdf.toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1")).join("\n");

describe("Launch Check report PDF", () => {
  it("downloads a PDF with the score, verdict and every open finding, without code or keys", async () => {
    const { c, report } = await finishedScan();
    const rls = report.findings.find((f: { category: string }) => f.category === "database") ?? report.findings.at(-1);
    await c.post(`/findings/${encodeURIComponent(rls.id)}/ignore`, { reason: "Test table only" });

    const res = await pdfOf(c.cookie(), report.scan.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="launch-check-glow-salon-pune-\d{4}-\d{2}-\d{2}\.pdf"$/);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const pdf = res.rawPayload;
    expect(pdf.subarray(0, 8).toString()).toBe("%PDF-1.4");
    expect(pdf.toString("latin1").trimEnd().endsWith("%%EOF")).toBe(true);

    const text = textOf(pdf);
    expect(text).toContain("Glow Salon (Pune)");
    expect(text).toContain(String(report.scan.score));
    expect(text).toContain("Not ready to launch");
    const open = report.findings.filter((f: { status: string; id: string }) => f.status === "open" && f.id !== rls.id);
    expect(text).toContain(`Problems to fix (${open.length})`);
    for (const f of open.slice(0, 5)) expect(text.replace(/\n/g, " ")).toContain(f.title.split(" ").slice(0, 3).join(" "));
    expect(text).toContain("Ignored (1)");
    expect(text).toContain("reason: Test table only");
    expect(text).toMatch(/Page 1 of \d+/);
    expect(pdf.toString("latin1")).not.toContain("sk_live_");
  });

  it("is only for members of the workspace", async () => {
    const { report } = await finishedScan();
    const other = await signUp(t.app);
    expect((await pdfOf(other.c.cookie(), report.scan.id)).statusCode).toBe(404);
    expect((await pdfOf("", report.scan.id)).statusCode).toBe(401);
  });

  it("refuses checks that have not finished, and says when nothing is open", () => {
    const scan = { id: "scan_x", projectId: "p", projectName: "Shop", source: "built", status: "running", startedAt: new Date().toISOString() };
    expect(() => reportPdf({ scan, findings: [], history: [] } as never)).toThrow(/not finished/);
    const done = reportPdf({ scan: { ...scan, status: "completed", score: 100, categoryScores: { secrets: 100 } }, findings: [], history: [] } as never);
    expect(textOf(done)).toContain("No open problems were found");
    expect(reportFileName("  ", "2026-12-10T00:00:00Z")).toBe("launch-check-project-2026-12-10.pdf");
  });
});
