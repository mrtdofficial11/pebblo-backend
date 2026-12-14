import { findFile, grep, isClient, isExample, isScript, isServer, isTest, lineAt, snippetAt } from "./helpers.ts";
import type { Match, Rule, ScanFile } from "./types.ts";

/** Known-vulnerable package versions: package, versions below `fixed` are affected (within `from` when given). */
const ADVISORIES: { pkg: string; ranges: { from?: string; fixed: string }[]; severity: "critical" | "high" | "medium"; issue: string }[] = [
  { pkg: "next", ranges: [{ from: "11.1.4", fixed: "12.3.5" }, { from: "13.0.0", fixed: "13.5.9" }, { from: "14.0.0", fixed: "14.2.25" }, { from: "15.0.0", fixed: "15.2.3" }], severity: "critical", issue: "lets visitors skip middleware checks such as login (CVE-2025-29927)" },
  { pkg: "lodash", ranges: [{ fixed: "4.17.21" }], severity: "high", issue: "has prototype pollution and command injection bugs (CVE-2021-23337)" },
  { pkg: "minimist", ranges: [{ fixed: "1.2.6" }], severity: "high", issue: "has a prototype pollution bug (CVE-2021-44906)" },
  { pkg: "jsonwebtoken", ranges: [{ fixed: "9.0.0" }], severity: "high", issue: "can accept unsafe keys and algorithms (CVE-2022-23539/23540/23541)" },
  { pkg: "axios", ranges: [{ fixed: "0.21.2" }], severity: "high", issue: "has a request forgery and a ReDoS bug (CVE-2021-3749)" },
  { pkg: "node-fetch", ranges: [{ fixed: "2.6.7" }], severity: "medium", issue: "can leak cookies to other sites on redirect (CVE-2022-0235)" },
  { pkg: "express", ranges: [{ fixed: "4.19.2" }], severity: "medium", issue: "has an open redirect bug (CVE-2024-29041)" },
];

const parseVersion = (v: string) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const lt = (a: number[], b: number[]) => a[0]! !== b[0]! ? a[0]! < b[0]! : a[1]! !== b[1]! ? a[1]! < b[1]! : a[2]! < b[2]!;

function packageJsons(files: ScanFile[]) {
  return files
    .filter((f) => /(^|\/)package\.json$/.test(f.path) && !f.path.includes("node_modules/"))
    .flatMap((f) => {
      try {
        const j = JSON.parse(f.content) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        return [{ file: f, deps: { ...j.devDependencies, ...j.dependencies } }];
      } catch {
        return [];
      }
    });
}

const indexHtml = (files: ScanFile[]) => files.find((f) => f.path === "index.html") ?? files.find((f) => /(^|\/)index\.html$/.test(f.path));
const atStart = (f: ScanFile) => ({ file: f.path, line: 1, snippet: snippetAt(f.content, 1), key: f.path });

/** Groups 4-7: security headers, rate limits and input, packages, deploy and store readiness. */
export const readinessRules: Rule[] = [
  {
    key: "no-csp",
    group: 4,
    category: "headers",
    severity: "medium",
    title: () => "No Content Security Policy",
    explanation: "The app does not tell browsers which scripts are allowed to run.",
    why: "A Content Security Policy is the browser's last line of defence if someone manages to inject a script into your pages.",
    howToFix: "Add a Content-Security-Policy header in your hosting config (or a <meta http-equiv=\"Content-Security-Policy\"> tag) that allows only your own scripts.",
    find: ({ files }) => {
      const html = indexHtml(files);
      if (!html) return [];
      const has = files.some((f) => /content-security-policy/i.test(f.content) && (/\.html$|_headers$|vercel\.json$|netlify\.toml$/.test(f.path) || isServer(f.path)));
      return has ? [] : [atStart(html)];
    },
  },
  {
    key: "cors-any",
    group: 4,
    category: "headers",
    severity: "medium",
    title: () => "Any website can call your API",
    explanation: "Your server allows requests from every website (Access-Control-Allow-Origin: *).",
    why: "Other sites can call your API from their visitors' browsers, which makes scraping and abuse easier.",
    howToFix: "Allow only your own domain, for example origin: \"https://yourapp.com\".",
    find: ({ files }) => grep(files, /Access-Control-Allow-Origin["'`]?\s*[,:]\s*["'`]\*|origin\s*:\s*["'`]\*["'`]|\bcors\(\s*\)/, (p) => isScript(p) || /\.json$|\.toml$|_headers$/.test(p)),
  },
  {
    key: "mixed-content",
    group: 4,
    category: "headers",
    severity: "medium",
    title: () => "Page loads files over plain http",
    explanation: "A script, style or image is loaded from an http:// address instead of https://.",
    why: "Browsers block or warn about insecure files on secure pages, and the file can be changed in transit.",
    howToFix: "Change the address to https:// or host the file with your app.",
    find: ({ files }) => grep(files, /(?:src|href)\s*=\s*["']http:\/\/(?!localhost|127\.0\.0\.1)[^"']+["']/i, (p) => /\.html?$|\.[jt]sx$|\.vue$|\.svelte$/.test(p)),
  },
  {
    key: "unsafe-html",
    group: 5,
    category: "abuse",
    severity: "high",
    title: (m) => `Raw HTML is shown without cleaning in ${m.file}`,
    explanation: "The app puts text straight into the page as HTML (dangerouslySetInnerHTML or innerHTML) without cleaning it first.",
    why: "If that text comes from a user, they can add a script that runs for every visitor and steals their sessions.",
    howToFix: "Show text as plain text, or clean it first with a library such as DOMPurify.",
    find: ({ files }) =>
      grep(files, /dangerouslySetInnerHTML|\.innerHTML\s*=\s*(?!["'`][^"'`$]*["'`]\s*;)/, (p) => isClient(p)).filter((m) => {
        const f = files.find((x) => x.path === m.file)!;
        return !/dompurify|sanitize/i.test(f.content);
      }),
  },
  {
    key: "eval",
    group: 5,
    category: "abuse",
    severity: "high",
    title: (m) => `Code runs text as a program in ${m.file}`,
    explanation: "The app uses eval or new Function, which runs text as code.",
    why: "If any part of that text can come from a visitor, they can run their own code inside your app.",
    howToFix: "Replace eval with normal code (for example JSON.parse for data).",
    find: ({ files }) => grep(files, /\beval\s*\(|\bnew\s+Function\s*\(/, (p) => isScript(p) && !isTest(p)),
  },
  {
    key: "no-rate-limit",
    group: 5,
    category: "abuse",
    severity: "medium",
    title: () => "No rate limit on sign-in, sign-up or OTP",
    explanation: "Your server has sign-in, sign-up or OTP endpoints but nothing limits how often they can be called.",
    why: "Attackers can try thousands of passwords, or run up your SMS bill by requesting OTPs in a loop.",
    howToFix: "Add a rate limit (for example 10 attempts a minute per IP and per account) to these endpoints.",
    find: ({ files }) => {
      if (files.some((f) => /rate.?limit|limiter|throttle|upstash\/ratelimit/i.test(f.content))) return [];
      return grep(files, /\.(?:post|route)\(\s*["'`][^"'`]*(?:login|signin|sign-in|signup|sign-up|otp|verify)[^"'`]*["'`]/i, (p) => isScript(p) && isServer(p), 1).slice(0, 1);
    },
  },
  {
    key: "vulnerable-package",
    group: 6,
    category: "packages",
    severity: (m) => ADVISORIES.find((a) => a.pkg === m.subject)?.severity ?? "medium",
    title: (m) => `${m.subject} has a known security bug`,
    explanation: (m) => `The version of ${m.subject} in package.json ${ADVISORIES.find((a) => a.pkg === m.subject)?.issue ?? "has a known bug"}.`,
    why: "Attackers look for apps on known-vulnerable versions because the bugs are public and easy to use.",
    howToFix: (m) => `Update ${m.subject} to the latest version and test your app.`,
    find: ({ files }) => {
      const out: Match[] = [];
      for (const { file, deps } of packageJsons(files)) {
        for (const a of ADVISORIES) {
          const spec = deps[a.pkg];
          const v = spec ? parseVersion(spec) : null;
          if (!v) continue;
          const hit = a.ranges.some((r) => (!r.from || !lt(v, parseVersion(r.from)!)) && lt(v, parseVersion(r.fixed)!));
          if (!hit) continue;
          const i = file.content.indexOf(`"${a.pkg}"`);
          const line = lineAt(file.content, Math.max(0, i));
          out.push({ file: file.path, line, snippet: snippetAt(file.content, line), subject: a.pkg, key: a.pkg });
        }
      }
      return out;
    },
  },
  {
    key: "no-lockfile",
    group: 6,
    category: "packages",
    severity: "low",
    title: () => "Package versions are not locked",
    explanation: "There is a package.json but no lock file (package-lock.json, yarn.lock, pnpm-lock.yaml or bun.lock).",
    why: "Each install can pull different versions, so a broken or malicious update can slip in without you noticing.",
    howToFix: "Run npm install once and keep the package-lock.json file with your code.",
    find: ({ files }) => {
      const pkg = findFile(files, /^package\.json$/);
      if (!pkg || findFile(files, /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/)) return [];
      return [atStart(pkg)];
    },
  },
  {
    key: "localhost-url",
    group: 7,
    category: "deploy",
    severity: "high",
    title: (m) => `App still points at localhost in ${m.file}`,
    explanation: "The code calls an address on localhost, which only exists on the developer's computer.",
    why: "Once published, these calls fail for every visitor, so that part of the app will not work.",
    howToFix: "Read the address from an environment variable and set it to your live server's URL.",
    find: ({ files }) => grep(files, /["'`]https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?[^"'`]*["'`]/, (p) => isClient(p) && !isExample(p), 2),
  },
  {
    key: "no-viewport",
    group: 7,
    category: "deploy",
    severity: "medium",
    title: () => "Page is not set up for phones",
    explanation: "index.html has no viewport tag, so phones show the desktop layout zoomed out.",
    why: "Most visitors in India use phones. Without it, text is tiny and buttons are hard to tap.",
    howToFix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the <head> of index.html.',
    find: ({ files }) => {
      const html = indexHtml(files);
      return html && !/name\s*=\s*["']viewport["']/i.test(html.content) ? [atStart(html)] : [];
    },
  },
  {
    key: "no-title",
    group: 7,
    category: "seo",
    severity: "low",
    title: () => "Page has no title or description",
    explanation: "index.html is missing a <title> or a meta description.",
    why: "Google and WhatsApp link previews use these. Without them your app looks unfinished when shared.",
    howToFix: 'Add <title>Your app name</title> and <meta name="description" content="One sentence about your app"> to the <head>.',
    find: ({ files }) => {
      const html = indexHtml(files);
      if (!html) return [];
      const title = /<title>\s*[^<\s][^<]*<\/title>/i.test(html.content);
      const desc = /name\s*=\s*["']description["']/i.test(html.content);
      return title && desc ? [] : [atStart(html)];
    },
  },
  {
    key: "img-alt",
    group: 7,
    category: "seo",
    severity: "low",
    title: (m) => `${m.subject} image${m.subject === "1" ? " has" : "s have"} no description`,
    explanation: "Some images have no alt text.",
    why: "Screen readers cannot describe them to blind visitors, and search engines cannot understand them.",
    howToFix: 'Add a short alt="…" to each image that shows something meaningful (use alt="" for decoration).',
    find: ({ files }) => {
      const hits = grep(files, /<img\b(?![^>]*\balt\s*=)[^>]*>/i, (p) => /\.html?$|\.[jt]sx$|\.vue$|\.svelte$/.test(p), 50);
      return hits.length ? [{ ...hits[0]!, subject: String(hits.length), key: "img-alt" }] : [];
    },
  },
  {
    key: "console-logs",
    group: 7,
    category: "deploy",
    severity: "low",
    title: (m) => `${m.subject} debug log${m.subject === "1" ? "" : "s"} left in the code`,
    explanation: "console.log calls are still in the app's code.",
    why: "They can print customer data or internal details into any visitor's browser console.",
    howToFix: "Remove the console.log lines, or keep them out of production builds.",
    find: ({ files }) => {
      const hits = grep(files, /\bconsole\.log\(/, (p) => isClient(p), 50);
      return hits.length >= 3 ? [{ ...hits[0]!, subject: String(hits.length), key: "console-logs" }] : [];
    },
  },
  {
    key: "pwa-manifest",
    group: 7,
    category: "store",
    severity: "medium",
    title: () => "Installable app is missing its manifest",
    explanation: "This project is a mobile web app, but there is no web app manifest.",
    why: "Without a manifest, phones will not offer \"Add to home screen\" and the app cannot be listed in app stores as a PWA.",
    howToFix: "Add a manifest.webmanifest with the app name, icons (192 and 512 px) and colours, and link it from index.html.",
    find: ({ files, platform }) => {
      if (platform !== "pwa") return [];
      const html = indexHtml(files);
      const has = files.some((f) => /manifest\.(webmanifest|json)$/.test(f.path)) || (html && /rel\s*=\s*["']manifest["']/i.test(html.content));
      return has || !html ? [] : [atStart(html)];
    },
  },
];
