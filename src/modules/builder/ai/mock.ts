import { AiError, type AiEvent, type AiProvider, type AiRequest, type FixRequest, type FixResult } from "./types.ts";

/** Canned replies for tests and offline work (AI_PROVIDER=mock). Say "fail" to get an error. */
/**
 * Canned fixes for a few page-level findings, so tests and offline work can apply real changes.
 * Anything else returns an unchanged-looking edit that the verification step will reject.
 */
async function mockFix(req: FixRequest): Promise<FixResult> {
  req.onWriting?.();
  const page = req.files.find((f) => f.path === "index.html");
  const add = (tag: string) => {
    const html = page!.content;
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`);
    if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>\n${tag}\n</head>`);
    return `${tag}\n${html}`;
  };
  const by: Record<string, () => FixResult["files"]> = {
    "no-viewport": () => [{ path: "index.html", content: add('<meta name="viewport" content="width=device-width, initial-scale=1">') }],
    "no-csp": () => [{ path: "index.html", content: add(`<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`) }],
  };
  const files = page && by[req.finding.ruleKey] ? by[req.finding.ruleKey]!() : [{ path: req.finding.file ?? "index.html", content: `${req.files[0]?.content ?? ""}\n` }];
  return { explanation: `Fixed: ${req.finding.title}.`, risk: "low", riskReason: "Only adds a tag to the page head.", files, model: "mock", usage: { inputTokens: 0, outputTokens: 0 } };
}

export const mockProvider: AiProvider = {
  fix: mockFix,
  async *reply(req: AiRequest): AsyncGenerator<AiEvent> {
    if (/\bfail\b/i.test(req.text)) throw new AiError("unavailable", "The AI service did not respond. No credits were used.");
    if (req.mode === "plan") {
      const text = `Here is my plan for "${req.text.trim()}":\n\n1. Add the new section.\n2. Connect it to the layout.\n3. Check it on phones.`;
      for (const chunk of text.split(/(\s+)/)) yield { type: "text", chunk };
      yield { type: "result", result: { text, edits: {}, summary: "", suggestions: ["Build it"], model: "mock" } };
      return;
    }
    const text = "I added a contact section to your home page.";
    for (const chunk of text.split(/(\s+)/)) yield { type: "text", chunk };
    yield { type: "step", label: "Writing the changes" };
    const html = `<!doctype html><html><body><h1>${escapeHtml(req.projectName)}</h1><section id="contact"><h2>Contact us</h2></section></body></html>`;
    yield {
      type: "result",
      result: {
        text,
        edits: { "index.html": html, "src/Contact.tsx": "export function Contact() {\n  return <section>Contact us</section>;\n}\n" },
        summary: "Added a contact section",
        suggestions: ["Add a map", "Add WhatsApp chat"],
        previewHtml: html,
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    };
  },
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
