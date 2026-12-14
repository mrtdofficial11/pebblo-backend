import type { Match, ScanFile } from "./types.ts";

/** Patterns that look like real credentials. Also used to blank them out of snippets. */
export const SECRET_PATTERNS: { name: string; re: RegExp; severity: "critical" | "high" }[] = [
  { name: "Stripe live secret key", re: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g, severity: "critical" },
  { name: "Stripe test secret key", re: /\bsk_test_[0-9A-Za-z]{16,}\b/g, severity: "high" },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/g, severity: "critical" },
  { name: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, severity: "critical" },
  { name: "OpenAI API key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g, severity: "critical" },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, severity: "critical" },
  { name: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, severity: "high" },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g, severity: "high" },
  { name: "private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, severity: "critical" },
  { name: "Razorpay secret", re: /\bkey_secret\s*[:=]\s*["'`][A-Za-z0-9]{12,}["'`]/g, severity: "critical" },
];

/** Keeps the first few characters of anything secret-looking, so reports never re-leak a key. */
export function redact(text: string): string {
  let out = text;
  for (const { re } of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, "g"), (m) => `${m.slice(0, 8)}••••••••`);
  // JWTs (Supabase keys and others)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, (m) => `${m.slice(0, 10)}••••••••`);
  // KEY=value lines in env files
  out = out.replace(/^([A-Z0-9_]*(?:SECRET|KEY|TOKEN|PASSWORD)[A-Z0-9_]*\s*=\s*)(.+)$/gm, (_m, k: string) => `${k}••••••••`);
  return out;
}

export const lineAt = (content: string, index: number) => content.slice(0, index).split("\n").length;

/** The matched line with one line either side, trimmed and redacted. */
export function snippetAt(content: string, line: number): string {
  const lines = content.split("\n");
  return redact(
    lines
      .slice(Math.max(0, line - 2), Math.min(lines.length, line + 1))
      .map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l))
      .join("\n"),
  );
}

const CODE = /\.(m?[jt]sx?|cjs|vue|svelte|astro|html?|php|py|rb|go|sql|json|toml|ya?ml|env.*|rules)$/i;
export const isText = (p: string) => CODE.test(p) || /(^|\/)\.env(\.|$)/.test(p) || /(^|\/)(Dockerfile|_headers)$/.test(p);
export const isExample = (p: string) => /\.(example|sample|template)$|\.env\.(example|sample)/i.test(p) || /(^|\/)(README|CHANGELOG)[^/]*$/i.test(p);
export const isTest = (p: string) => /(^|\/)(__tests__|tests?|e2e|spec)\//.test(p) || /\.(test|spec)\.[jt]sx?$/.test(p);
export const isScript = (p: string) => /\.(m?[jt]sx?|cjs|vue|svelte|astro)$/i.test(p);
/** Code that runs on a server, not in the visitor's browser. */
export const isServer = (p: string) =>
  /(^|\/)(server|api|backend|functions|supabase\/functions|netlify\/functions|lambda|pages\/api|app\/api)\//.test(p) ||
  /\.server\.[jt]sx?$/.test(p) ||
  /(^|\/)route\.[jt]s$/.test(p);
export const isClient = (p: string) => isScript(p) && !isServer(p) && !isTest(p) && !/(^|\/)(vite|next|webpack|tailwind|postcss|eslint|vitest|playwright)\.config/.test(p);

/** Every match of a regex across the chosen files, capped per file. */
export function grep(files: ScanFile[], re: RegExp, filter: (p: string) => boolean, perFile = 5): Match[] {
  const out: Match[] = [];
  for (const f of files) {
    if (!filter(f.path)) continue;
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = g.exec(f.content)) && n < perFile) {
      const line = lineAt(f.content, m.index);
      out.push({ file: f.path, line, snippet: snippetAt(f.content, line), subject: m[1], key: m[0].slice(0, 80) });
      n++;
      if (m[0].length === 0) g.lastIndex++;
    }
  }
  return out;
}

export const findFile = (files: ScanFile[], re: RegExp) => files.find((f) => re.test(f.path));
