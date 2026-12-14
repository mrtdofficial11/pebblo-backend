import type { AppContext } from "../../plugins/context.ts";
import { AppError, badRequest } from "../../lib/errors.ts";
import { isBlockedAddress } from "../../lib/public-fetch.ts";
import { lookup } from "../sites/dns.ts";
import { SECRET_PATTERNS } from "../scans/engine/helpers.ts";

type Severity = "critical" | "high" | "medium" | "low";
export interface QuickFinding {
  id: string;
  severity: Severity;
  title: string;
  teaser: string;
}
export interface QuickCheckResult {
  url: string;
  score: number;
  findings: QuickFinding[];
  skipped: string[];
  checkedAt: string;
}

/** What only the full check (with the code) can look at. */
const SKIPPED = ["Database rules", "Login protection", "Payment webhooks", "Rate limits and input checks", "Vulnerable packages", "Build and deploy errors"];
const PENALTY: Record<Severity, number> = { critical: 22, high: 12, medium: 7, low: 3 };
const CACHE_MS = 10 * 60_000;
const MAX_RUNNING = 4;
const MAX_SCRIPTS = 8;
const SLOW_MS = 3000;

const cache = new Map<string, { at: number; result: QuickCheckResult }>();
let running = 0;

/** "myshop.in", "https://myshop.in/path" → https://myshop.in. Host names only: no IPs, ports or single labels. */
export function normalizeSiteUrl(input: string) {
  const raw = input.trim();
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.port || u.username || u.password) return null;
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(host)) return null;
  return `https://${host}`;
}

const header = (res: Response, name: string) => res.headers.get(name) ?? "";

/** Runs the outside checks once per site every 10 minutes at most; repeat requests get the same result. */
export async function quickCheck(ctx: AppContext, input: string): Promise<QuickCheckResult> {
  const origin = normalizeSiteUrl(input);
  if (!origin) throw badRequest("Enter a website address, like myshop.in.");
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
  if (running >= MAX_RUNNING) throw new AppError(503, "busy", "Many checks are running right now. Try again in a minute.");
  running++;
  try {
    const result = await runChecks(ctx, origin);
    cache.set(origin, { at: Date.now(), result });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return result;
  } finally {
    running--;
  }
}

/** Test hook. */
export const clearQuickCheckCache = () => cache.clear();

async function runChecks(ctx: AppContext, origin: string): Promise<QuickCheckResult> {
  const host = new URL(origin).hostname;
  // The fetch refuses private addresses at connect time too; this gives a clear message first.
  const addresses = await lookup(() => ctx.dns.resolve4(host)).catch(() => [] as string[]);
  if (addresses.some(isBlockedAddress)) throw badRequest("That address points to a private network, so it cannot be checked.");

  const ua = `PebbloQuickCheck/1.0 (+${ctx.env.APP_ORIGIN[0]}/free-check)`;
  const get = async (url: string, opts: { follow?: boolean } = {}) => {
    let current = url;
    for (let hop = 0; hop < 5; hop++) {
      const res = await ctx.publicFetch(current, { headers: { "user-agent": ua, accept: "text/html,*/*" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const loc = res.headers.get("location");
      if (!opts.follow || res.status < 300 || res.status >= 400 || !loc) return { res, url: current };
      const next = new URL(loc, current);
      if (next.protocol !== "https:" && next.protocol !== "http:") return { res, url: current };
      if (normalizeSiteUrl(next.origin) === null) throw badRequest("The site redirects somewhere that cannot be checked.");
      current = next.href;
    }
    throw badRequest("The site redirects too many times.");
  };

  const findings: QuickFinding[] = [];
  const add = (f: QuickFinding) => findings.some((x) => x.id === f.id) || findings.push(f);

  // 1. Load the page, over HTTPS if possible.
  const started = Date.now();
  let page: { res: Response; url: string };
  let html = "";
  try {
    page = await get(`${origin}/`, { follow: true });
  } catch (e) {
    if (e instanceof AppError) throw e;
    try {
      page = await get(`http://${host}/`, { follow: true });
      add({ id: "no-https", severity: "critical", title: "Your site does not load over HTTPS", teaser: "Passwords and payment details travel in the clear, and browsers mark the site as not secure." });
    } catch (e2) {
      if (e2 instanceof AppError) throw e2;
      throw new AppError(422, "unreachable", "We could not load that site. Check the address and that it is online.");
    }
  }
  const elapsed = Date.now() - started;
  if (page.res.status >= 400) throw new AppError(422, "unreachable", `The site answered with an error (${page.res.status}). Check the address and that it is online.`);
  html = await page.res.text();
  const finalUrl = new URL(page.url);
  const https = finalUrl.protocol === "https:";
  if (!https) add({ id: "no-https", severity: "critical", title: "Your site does not use HTTPS", teaser: "Passwords and payment details travel in the clear, and browsers mark the site as not secure." });

  // 2. Plain http should move people to https.
  if (https) {
    const plain = await get(`http://${host}/`).catch(() => null);
    const loc = plain?.res.headers.get("location") ?? "";
    if (plain && !(plain.res.status >= 300 && plain.res.status < 400 && loc.startsWith("https://"))) {
      add({ id: "http-open", severity: "medium", title: "The http:// address does not move people to https://", teaser: "Visitors who type the address without https stay on an unprotected connection." });
    }
  }

  // 3. Security headers.
  const res = page.res;
  const csp = header(res, "content-security-policy");
  if (https && !/max-age=\d{6,}/i.test(header(res, "strict-transport-security"))) add({ id: "hsts", severity: "medium", title: "HTTPS is not enforced with HSTS", teaser: "Visitors on public Wi-Fi can be sent to a fake copy of your site." });
  if (!csp) add({ id: "csp", severity: "medium", title: "No Content-Security-Policy header", teaser: "If an attacker gets a script onto a page, nothing stops it from running." });
  if (!/deny|sameorigin/i.test(header(res, "x-frame-options")) && !/frame-ancestors/i.test(csp)) add({ id: "frame", severity: "low", title: "The site can be shown inside other sites", teaser: "Others can trick your users into clicking hidden buttons (clickjacking)." });
  if (!/nosniff/i.test(header(res, "x-content-type-options"))) add({ id: "nosniff", severity: "low", title: "Browsers may guess file types", teaser: "Without X-Content-Type-Options, an uploaded file can be run as a script." });
  const banner = `${header(res, "server")} ${header(res, "x-powered-by")}`;
  if (/\d+\.\d+/.test(banner)) add({ id: "version", severity: "low", title: "The server announces its software version", teaser: "Attackers can look up known bugs for that exact version." });

  // 4. Cookies that look like sessions should be Secure and HttpOnly.
  const cookies = res.headers.getSetCookie?.() ?? [];
  if (cookies.some((c) => /^(session|sess|sid|connect\.sid|auth|token|jwt|access)/i.test(c) && (!/;\s*secure/i.test(c) || !/;\s*httponly/i.test(c)))) {
    add({ id: "cookie", severity: "medium", title: "A login cookie is missing Secure or HttpOnly", teaser: "Scripts or an unprotected connection could read the session and sign in as your user." });
  }

  // 5. Keys in the page and its scripts (same site only, a few files).
  const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)]
    .map((m) => { try { return new URL(m[1]!, finalUrl); } catch { return null; } })
    .filter((u): u is URL => !!u && u.hostname === finalUrl.hostname)
    .slice(0, MAX_SCRIPTS);
  let jsBytes = 0;
  const sources = [html];
  for (const s of scripts) {
    const r = await get(s.href).catch(() => null);
    if (!r || r.res.status !== 200) continue;
    const text = await r.res.text();
    jsBytes += text.length;
    sources.push(text);
  }
  const leaked = new Set<string>();
  for (const src of sources) {
    for (const p of SECRET_PATTERNS) if (p.severity === "critical" && new RegExp(p.re.source).test(src)) leaked.add(p.name);
    if (serviceRoleJwt(src)) leaked.add("Supabase service-role key");
  }
  if (leaked.size) add({ id: "bundle-key", severity: "critical", title: "A secret key is visible in your page source", teaser: `We found a ${[...leaked][0]} in the code your site sends to browsers. Anyone can copy it and use it as you. Remove it and replace the key.` });

  // 6. Files that should never be public.
  const exposed = async (path: string, looksReal: (body: string, type: string) => boolean) => {
    const r = await get(`${finalUrl.origin}${path}`).catch(() => null);
    if (!r || r.res.status !== 200) return false;
    const body = (await r.res.text()).slice(0, 20_000);
    return looksReal(body, header(r.res, "content-type"));
  };
  if (await exposed("/.env", (b, t) => !/html/i.test(t) && !/<html|<!doctype/i.test(b) && /^\s*[A-Z][A-Z0-9_]*\s*=/m.test(b))) {
    add({ id: "dotenv", severity: "critical", title: "Your .env file can be downloaded", teaser: "It usually holds database passwords and payment keys. Block it on the server and replace every key in it." });
  }
  if (await exposed("/.git/config", (b) => /\[core\]/.test(b))) {
    add({ id: "git", severity: "critical", title: "Your .git folder is public", teaser: "Anyone can download your source code and its history, including old keys." });
  }

  // 7. SEO and speed basics.
  const hasTitle = /<title[^>]*>\s*[^<\s][^<]*<\/title>/i.test(html);
  const hasDesc = /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}/i.test(html) || /<meta[^>]+content=["'][^"']{10,}["'][^>]+name=["']description["']/i.test(html);
  const hasOg = /<meta[^>]+property=["']og:(title|image)["']/i.test(html);
  if (!hasTitle || !hasDesc || !hasOg) add({ id: "meta", severity: "low", title: "Missing page title, description or social preview", teaser: "Links look plain in search results and when shared on WhatsApp." });
  if (!/<meta[^>]+name=["']viewport["']/i.test(html)) add({ id: "viewport", severity: "low", title: "The page is not set up for phones", teaser: "Without a viewport tag, phones show a tiny desktop page." });
  if (elapsed > SLOW_MS) add({ id: "slow", severity: "low", title: "The page is slow to answer", teaser: `It took ${(elapsed / 1000).toFixed(1)} seconds to load the page itself, before images and scripts.` });
  if (jsBytes > 1_500_000) add({ id: "heavy-js", severity: "low", title: "Large scripts slow the first load", teaser: `The page loads about ${(jsBytes / 1_000_000).toFixed(1)} MB of JavaScript, which is slow on a phone connection.` });

  const order: Severity[] = ["critical", "high", "medium", "low"];
  findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const raw = Math.max(20, 100 - findings.reduce((n, f) => n + PENALTY[f.severity], 0));
  const score = findings.some((f) => f.severity === "critical") ? Math.min(raw, 69) : raw;
  ctx.log.info({ host, score, findings: findings.map((f) => f.id) }, "quick check");
  return { url: origin, score, findings, skipped: SKIPPED, checkedAt: new Date().toISOString() };
}

/** A Supabase service-role key is a JWT whose payload says role "service_role". */
function serviceRoleJwt(text: string) {
  for (const m of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) {
    try {
      if (/"role"\s*:\s*"service_role"/.test(Buffer.from(m[1]!, "base64url").toString("utf8"))) return true;
    } catch {
      /* not a JWT */
    }
  }
  return false;
}
