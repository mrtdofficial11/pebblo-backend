/**
 * `npm run demo:admin`: builds a separate demo database (.data/admin-demo) full of made-up customers, teams,
 * payments, projects, Launch Checks, AI usage, waitlist sign-ups, support messages, incidents and announcements,
 * so every page of the admin console has something to show. Your normal development data (.data/pglite) is not touched.
 *
 * Then: `npm run dev:demo` to run the API on it, and sign in to the console with an ADMIN_EMAILS account.
 * The script asks for a password for each admin account (hidden). DEMO_ADMIN_PASSWORD skips the question.
 *
 * Every email address is @example.com / .org / .net (reserved, never delivered).
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.ts";
import { planPrice, type PlanId } from "../config/plans.ts";
import { openDatabase } from "../db/client.ts";
import {
  adminAudit,
  aiRuns,
  announcementDeliveries,
  announcements,
  CATEGORIES,
  deploys,
  findings,
  fixes,
  invoices,
  memberships,
  orders,
  projects,
  PROJECT_SOURCES,
  scans,
  SEVERITIES,
  sites,
  spendControls,
  statusIncidents,
  statusUpdates,
  subscriptions,
  supportTickets,
  usage,
  users,
  waitlist,
  workspaces,
} from "../db/schema/index.ts";
import { hashPassword } from "../lib/password.ts";
import { password as passwordRule } from "../modules/auth/schemas.ts";
import { DEFAULT_PREFS } from "../modules/account/service.ts";
import { askHidden } from "./prompt.ts";

const env = loadEnv();
if (env.DATABASE_URL) {
  console.error("demo:admin only builds the embedded demo database. Remove DATABASE_URL from .env first; it never writes to a real database.");
  process.exit(1);
}
const dir = resolve(process.env.ADMIN_DEMO_DIR || ".data/admin-demo");
if (dir === resolve(env.PGLITE_DIR) || dir === resolve(".data/pglite")) {
  console.error("The demo database must not be your normal development database. Pick another ADMIN_DEMO_DIR.");
  process.exit(1);
}
const MARKER = ".pebblo-admin-demo";
if (existsSync(dir) && readdirSync(dir).length && !existsSync(join(dir, MARKER))) {
  console.error(`${dir} has other files in it. Pick an empty folder with ADMIN_DEMO_DIR.`);
  process.exit(1);
}

// Admin passwords first, so a typo stops the script before anything is built.
const admins = env.ADMIN_EMAILS;
if (!admins.length) {
  console.error("Put your email in ADMIN_EMAILS in .env first, so you can sign in to the demo console.");
  process.exit(1);
}
let adminPassword = process.env.DEMO_ADMIN_PASSWORD ?? "";
if (!adminPassword) {
  console.log(`Choose a password for ${admins.join(", ")} in the demo database (only used there).`);
  adminPassword = await askHidden("Password (hidden, at least 8 characters): ");
  if ((await askHidden("Same password again: ")) !== adminPassword) {
    console.error("The passwords do not match. Nothing was built.");
    process.exit(1);
  }
}
const checked = passwordRule.safeParse(adminPassword);
if (!checked.success) {
  console.error(checked.error.issues[0]?.message ?? "Password not accepted.");
  process.exit(1);
}

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const database = await openDatabase({ dataDir: dir });
await database.migrate();
writeFileSync(join(dir, MARKER), "Made by npm run demo:admin. Safe to delete.\n");
const db = database.db;

// ---------- helpers ----------

let seed = 20261214;
/** Same data every run. */
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const int = (min: number, max: number) => Math.floor(rand() * (max - min + 1)) + min;
const pick = <T>(a: readonly T[]) => a[Math.floor(rand() * a.length)]!;
const chance = (p: number) => rand() < p;
let idn = 0;
const id = (prefix: string) => `${prefix}_demo${(++idn).toString(36).padStart(6, "0")}`;
const DAY = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY);
const addMonths = (d: Date, n: number) => {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x;
};
const fy = (d: Date) => {
  const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
};
async function insertMany<T>(table: Parameters<typeof db.insert>[0], rows: T[]) {
  for (let i = 0; i < rows.length; i += 400) if (rows.slice(i, i + 400).length) await db.insert(table).values(rows.slice(i, i + 400) as never);
}

const FIRST = ["Aarav", "Diya", "Vihaan", "Ananya", "Arjun", "Isha", "Kabir", "Meera", "Rohan", "Saanvi", "Aditya", "Priya", "Karan", "Nisha", "Rahul", "Sneha", "Vikram", "Pooja", "Siddharth", "Kavya", "Liam", "Emma", "Noah", "Olivia", "Lucas", "Sofia", "Mateo", "Chloe", "Yusuf", "Amara", "Kenji", "Hana", "Tariq", "Leila", "Daniel", "Grace"];
const LAST = ["Sharma", "Iyer", "Patel", "Reddy", "Nair", "Gupta", "Menon", "Rao", "Singh", "Das", "Kulkarni", "Joshi", "Mehta", "Khan", "Fernandes", "Smith", "Garcia", "Müller", "Rossi", "Tanaka", "Okafor", "Haddad", "Silva", "Chen", "Brown"];
const APPS = ["Tiffin Tracker", "Gym Buddy", "Invoice Mate", "Clinic Booking", "Fee Collector", "Recipe Box", "Tutor Finder", "Event RSVP", "Plant Care", "Expense Split", "Salon Slots", "Pet Diary", "Habit Streak", "Rent Reminder", "Quiz Arena", "Portfolio Site", "Bakery Orders", "Yoga Classes", "Lead Capture", "Book Club", "Travel Planner", "Wedding Site", "Coaching Hub", "Inventory Lite", "Job Board"];
const STATES = ["Karnataka", "Maharashtra", "Tamil Nadu", "Delhi", "Telangana", "Kerala", "Gujarat", "West Bengal", "Uttar Pradesh", "Rajasthan"];
const COMPANIES = ["Brightleaf Labs", "Chai Code Studio", "Northstar Digital", "Pixel Kitchen", "Sutra Apps", "Lotus Web Works", "Monsoon Media", "Kite Software"];
const MODELS = ["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
const ISSUE_TITLES: Record<string, string[]> = {
  secrets: ["Secret key visible in the browser code", "API key committed to the repository"],
  database: ["Table readable by anyone", "Row-level security turned off"],
  login: ["No limit on password attempts", "Password reset link never expires"],
  payments: ["Price taken from the browser", "Payment webhook not verified"],
  headers: ["Missing Content-Security-Policy", "Site can be framed by others"],
  packages: ["Package with a known security flaw", "Outdated framework version"],
  deploy: ["Debug mode left on", "Source maps published"],
  performance: ["Images not compressed", "Large JavaScript bundle"],
  seo: ["Page has no title", "No sitemap"],
  store: ["Privacy policy link missing", "App icon too small"],
  abuse: ["Contact form has no spam protection", "Sign-up open to bots"],
};

// ---------- people ----------

const pwHash = await hashPassword(randomBytes(24).toString("base64url")); // nobody can sign in as a demo customer
type Person = { id: string; name: string; email: string; createdAt: Date; currency: "INR" | "USD"; workspaceId: string };
const people: Person[] = [];
const userRows: (typeof users.$inferInsert)[] = [];
const TOTAL = 260;
for (let i = 0; i < TOTAL; i++) {
  // More sign-ups in recent months: growth.
  const days = Math.floor(365 * Math.pow(rand(), 1.5));
  const first = pick(FIRST);
  const last = pick(LAST);
  const currency = chance(0.78) ? "INR" : "USD";
  const email = `${first}.${last}${i}@${pick(["example.com", "example.org", "example.net"])}`.toLowerCase().replace("ü", "u");
  const createdAt = new Date(ago(days).getTime() - int(0, 20 * 3_600_000));
  const p: Person = { id: id("usr"), name: `${first} ${last}`, email, createdAt, currency, workspaceId: id("ws") };
  people.push(p);
  userRows.push({
    id: p.id,
    email,
    name: p.name,
    passwordHash: pwHash,
    emailVerified: chance(0.9),
    currency,
    timeZone: currency === "INR" ? "Asia/Kolkata" : pick(["Europe/London", "America/New_York", "Asia/Singapore", "Asia/Dubai"]),
    notificationPrefs: { ...DEFAULT_PREFS, product_news: { inApp: false, email: chance(0.32), whatsapp: false, slack: false } },
    ...(i % 70 === 13 ? { suspendedAt: ago(int(1, 30)), suspendedReason: pick(["Phishing pages", "Spam sign-ups", "Card testing"]) } : {}),
    createdAt,
    updatedAt: createdAt,
  });
}
// The admins: real sign-in, in the demo database only.
const adminHash = await hashPassword(adminPassword);
const adminPeople: Person[] = admins.map((email, i) => ({ id: id("usr"), name: i ? `Admin ${i + 1}` : "Pebblo Admin", email, createdAt: ago(400), currency: "INR", workspaceId: id("ws") }));
for (const a of adminPeople) userRows.push({ id: a.id, email: a.email, name: a.name, passwordHash: adminHash, emailVerified: true, createdAt: a.createdAt, updatedAt: a.createdAt });
await insertMany(users, userRows);

const everyone = [...people, ...adminPeople];
await insertMany(
  workspaces,
  everyone.map((p) => ({ id: p.workspaceId, name: `${p.name.split(" ")[0]}'s workspace`, createdAt: p.createdAt, updatedAt: p.createdAt })),
);
const memberRows: (typeof memberships.$inferInsert)[] = everyone.map((p) => ({ id: id("mem"), workspaceId: p.workspaceId, userId: p.id, email: p.email, role: "owner", status: "active", createdAt: p.createdAt }));

// Teams: 22 workspaces renamed after a company, with 1–3 colleagues (some still invited). Teams pay for Pro or Agency (seats).
const owners = people.filter((_, i) => i % 12 === 3);
const teamWs = new Set<string>();
for (const o of owners) {
  teamWs.add(o.workspaceId);
  await db.update(workspaces).set({ name: chance(0.5) ? pick(COMPANIES) : `${o.name.split(" ")[1]} & Co` }).where(eq(workspaces.id, o.workspaceId));
  const n = int(1, 3);
  for (let k = 0; k < n; k++) {
    const m = pick(people);
    if (m.id === o.id || memberRows.some((r) => r.workspaceId === o.workspaceId && r.userId === m.id)) continue;
    memberRows.push({ id: id("mem"), workspaceId: o.workspaceId, userId: m.id, email: m.email, role: pick(["admin", "editor", "editor", "viewer"]), status: "active", invitedBy: o.id, invitedAt: m.createdAt, createdAt: new Date(Math.max(o.createdAt.getTime(), m.createdAt.getTime()) + DAY) });
  }
  if (chance(0.5)) memberRows.push({ id: id("mem"), workspaceId: o.workspaceId, userId: null, email: `new.hire${idn}@example.com`, role: "editor", status: "invited", invitedBy: o.id, invitedAt: ago(int(1, 10)), createdAt: ago(int(1, 10)) });
}
await insertMany(memberships, memberRows);
await insertMany(usage, everyone.map((p) => ({ workspaceId: p.workspaceId, creditsUsed: int(0, 400), scansUsed: int(0, 12), aiFixesUsed: int(0, 6) })));
await insertMany(spendControls, everyone.map((p) => ({ workspaceId: p.workspaceId, monthlyCap: null, alertAt: 80, confirmFrom: null })));

// ---------- plans and payments ----------

let invoiceNo = 0;
const subRows: (typeof subscriptions.$inferInsert)[] = [];
const orderRows: (typeof orders.$inferInsert)[] = [];
const invoiceRows: (typeof invoices.$inferInsert)[] = [];
const paying: Person[] = [];
for (const p of everyone) {
  const age = (NOW - p.createdAt.getTime()) / DAY;
  const team = teamWs.has(p.workspaceId);
  const pays = !adminPeople.includes(p) && age > 3 && (team || chance(0.2));
  const comp = !pays && !adminPeople.includes(p) && chance(0.015);
  if (!pays) {
    const periodStart = addMonths(p.createdAt, Math.floor(age / 30.4));
    subRows.push(
      comp
        ? { workspaceId: p.workspaceId, plan: "pro", cycle: "monthly", currency: p.currency, paidVia: null, periodStart, renewsAt: new Date(NOW + int(10, 60) * DAY), updatedAt: ago(int(1, 20)) }
        : { workspaceId: p.workspaceId, plan: "free", currency: p.currency, periodStart, renewsAt: addMonths(periodStart, 1), updatedAt: p.createdAt },
    );
    continue;
  }
  paying.push(p);
  const seats = memberRows.filter((m) => m.workspaceId === p.workspaceId).length;
  const plan: Exclude<PlanId, "free"> = team ? (seats > 3 ? "agency" : pick(["pro", "agency"])) : pick(["starter", "starter", "pro"]);
  const cycle = chance(0.2) ? "annual" : "monthly";
  const months = cycle === "annual" ? 12 : 1;
  const start = new Date(p.createdAt.getTime() + int(1, Math.min(20, Math.floor(age) - 1)) * DAY);
  const amount = planPrice(plan, cycle, p.currency);
  const gstin = p.currency === "INR" && (team || chance(0.25)) ? `${int(10, 36)}AB${"CDEFG"[int(0, 4)]}${int(1000, 9999)}K1Z${int(1, 9)}` : undefined;
  const billedTo = { name: p.name, ...(team ? { company: pick(COMPANIES) } : {}), ...(gstin ? { gstin } : {}), ...(p.currency === "INR" ? { state: pick(STATES), country: "India" } : { country: pick(["United States", "United Kingdom", "Singapore", "UAE"]) }) };
  let at = start;
  let first = true;
  while (at.getTime() < NOW) {
    const tax = p.currency === "INR" ? Math.round(amount * 0.18) : 0;
    const failed = !first && chance(0.04);
    const oid = id("ord");
    let invoiceId: string | null = null;
    if (!failed) {
      invoiceId = id("inv");
      invoiceRows.push({ id: invoiceId, workspaceId: p.workspaceId, number: `DEMO/${fy(at)}/${String(++invoiceNo).padStart(4, "0")}`, item: `${plan[0]!.toUpperCase()}${plan.slice(1)} plan (${cycle})`, amount, tax, total: amount + tax, currency: p.currency, status: "paid", orderId: oid, paymentId: `pay_demo${idn}`, billedTo, createdAt: at });
    }
    orderRows.push({
      id: oid,
      workspaceId: p.workspaceId,
      userId: p.id,
      purchase: first ? { kind: "plan", plan, cycle } : { kind: "renewal", plan, cycle },
      item: `${plan} ${cycle}`,
      currency: p.currency,
      amount,
      tax,
      total: amount + tax,
      provider: p.currency === "INR" ? "razorpay" : "stripe",
      providerOrderId: `order_demo${idn}`,
      providerPaymentId: failed ? null : `pay_demo${idn}`,
      status: failed ? "failed" : "paid",
      failureReason: failed ? pick(["Card declined by the bank", "UPI mandate not approved", "Insufficient funds"]) : null,
      invoiceId,
      auto: !first,
      createdAt: at,
      paidAt: failed ? null : at,
    });
    first = false;
    at = addMonths(at, months);
  }
  const periodStart = addMonths(at, -months);
  const roll = rand();
  subRows.push({
    workspaceId: p.workspaceId,
    plan,
    cycle,
    currency: p.currency,
    paidVia: "gateway",
    periodStart,
    renewsAt: at,
    ...(roll < 0.12 ? { status: "cancelling", cancelReason: pick(["too_expensive", "missing_feature", "not_using", "switching"]), cancelDetail: "Demo reason" } : roll < 0.16 ? { status: "past_due", graceUntil: new Date(NOW + 5 * DAY) } : {}),
    updatedAt: roll < 0.12 ? ago(int(1, 200)) : periodStart,
  });
}
// A few customers who left: cancelled earlier, now on Free with a recorded reason.
for (const s of subRows.filter((s) => s.plan === "free").slice(0, 14)) Object.assign(s, { cancelReason: pick(["too_expensive", "not_using", "switching"]), updatedAt: ago(int(5, 300)) });
await insertMany(subscriptions, subRows);
await insertMany(orders, orderRows);
await insertMany(invoices, invoiceRows);

// ---------- projects, sites, Launch Checks, AI ----------

const projectRows: (typeof projects.$inferInsert)[] = [];
const siteRows: (typeof sites.$inferInsert)[] = [];
const deployRows: (typeof deploys.$inferInsert)[] = [];
const scanRows: (typeof scans.$inferInsert)[] = [];
const findingRows: (typeof findings.$inferInsert)[] = [];
const fixRows: (typeof fixes.$inferInsert)[] = [];
const runRows: (typeof aiRuns.$inferInsert)[] = [];
const spender = paying.find((p) => teamWs.has(p.workspaceId)) ?? paying[0]!;
for (const p of people) {
  const n = chance(0.35) ? 0 : int(1, paying.includes(p) ? 4 : 2);
  for (let k = 0; k < n; k++) {
    const created = new Date(p.createdAt.getTime() + int(0, Math.max(1, Math.floor((NOW - p.createdAt.getTime()) / DAY))) * DAY * rand());
    const pid = id("prj");
    const name = pick(APPS);
    const live = chance(0.35);
    const source = chance(0.6) ? "built" : pick(PROJECT_SOURCES);
    const score = chance(0.8) ? int(38, 98) : null;
    const takenDown = live && chance(0.03);
    const sub = `${name.toLowerCase().replace(/[^a-z]+/g, "-")}-${idn}`;
    projectRows.push({
      id: pid,
      workspaceId: p.workspaceId,
      name,
      source,
      status: live ? (score !== null && score < 55 ? "needs_attention" : "live") : "draft",
      latestScore: score,
      liveUrl: live ? `https://${sub}.pebbloapps.dev` : null,
      createdBy: p.id,
      ...(takenDown ? { takenDownAt: ago(int(1, 20)), takenDownReason: "Phishing page reported by a visitor" } : {}),
      createdAt: created,
      updatedAt: new Date(Math.min(NOW, created.getTime() + int(0, 60) * DAY)),
    });
    if (live) {
      const did = id("dep");
      deployRows.push({ id: did, projectId: pid, workspaceId: p.workspaceId, html: `<!doctype html><title>${name}</title><h1>${name}</h1>`, sha256: createHash("sha256").update(pid).digest("hex"), bytes: 1200, createdBy: p.id, createdAt: created });
      siteRows.push({ projectId: pid, workspaceId: p.workspaceId, subdomain: sub, liveDeployId: takenDown ? null : did });
    }
    if (score !== null) {
      const runs = int(1, 4);
      for (let r = 0; r < runs; r++) {
        const sid = id("scn");
        const startedAt = new Date(Math.min(NOW - 3_600_000, created.getTime() + (r + 1) * int(1, 20) * DAY));
        const last = r === runs - 1;
        const s = last ? score : int(30, 90);
        const counts = { critical: s < 50 ? int(1, 3) : 0, high: int(0, s < 70 ? 4 : 1), medium: int(0, 6), low: int(0, 8) };
        const failed = !last && chance(0.05);
        scanRows.push({ id: sid, workspaceId: p.workspaceId, projectId: pid, projectName: name, source, status: failed ? "failed" : "completed", trigger: r && chance(0.4) ? "scheduled" : "manual", score: failed ? null : s, counts: failed ? null : counts, progressDone: 100, progressFound: counts.critical + counts.high + counts.medium + counts.low, filesScanned: int(12, 240), startedBy: p.id, startedAt, finishedAt: new Date(startedAt.getTime() + int(30, 400) * 1000), heartbeatAt: startedAt, ...(failed ? { error: "The project could not be read." } : {}) } as typeof scans.$inferInsert);
        if (last && !failed) {
          for (const sev of SEVERITIES)
            for (let f = 0; f < counts[sev]; f++) {
              const category = pick(CATEGORIES);
              const fid = id("fnd");
              const title = pick(ISSUE_TITLES[category]!);
              findingRows.push({ id: fid, scanId: sid, workspaceId: p.workspaceId, ruleKey: `${category}.${f}`, fingerprint: `${sid}-${sev}-${f}`, category, severity: sev, title, explanation: `${title}.`, why: "Someone could misuse this.", howToFix: "Follow the steps in the report.", file: pick(["src/App.tsx", "src/lib/supabase.ts", "server/index.js", "index.html"]), line: int(1, 200), status: chance(0.2) ? "fixed" : "open" });
              if ((sev === "critical" || sev === "high") && chance(0.3)) {
                fixRows.push({ id: id("fix"), workspaceId: p.workspaceId, projectId: pid, scanId: sid, findingId: fid, status: pick(["ready", "applied", "pr_opened", "failed"]), model: pick(MODELS), inputTokens: int(8_000, 60_000), outputTokens: int(1_000, 8_000), credits: 0, createdBy: p.id, createdAt: new Date(startedAt.getTime() + 3_600_000) } as typeof fixes.$inferInsert);
              }
            }
        }
      }
    }
    // Builder AI runs over the last 75 days, more for paying customers.
    if (source === "built") {
      const count = int(2, paying.includes(p) ? 40 : 10);
      for (let r = 0; r < count; r++) {
        const at = new Date(Math.max(created.getTime(), NOW - int(0, 75) * DAY - int(0, 86_000_000)));
        if (at.getTime() > NOW) continue;
        const status = pick(["done", "done", "done", "done", "done", "stopped", "failed"] as const);
        const mode = chance(0.3) ? "plan" : "build";
        runRows.push({ id: id("run"), workspaceId: p.workspaceId, projectId: pid, userId: p.id, mode, status, credits: mode === "plan" ? int(1, 3) : int(3, 25), model: pick(MODELS), inputTokens: int(6_000, 90_000), outputTokens: status === "failed" ? 0 : int(800, 16_000), ...(status === "failed" ? { error: "The AI service was busy." } : {}), createdAt: at, finishedAt: new Date(at.getTime() + int(10, 240) * 1000) });
      }
    }
  }
}
// One workspace with a sudden jump in AI use today (shows on the AI page as a spike).
const spikeProject = projectRows.find((p) => p.workspaceId === spender.workspaceId) ?? projectRows[0]!;
for (let r = 0; r < 70; r++) {
  const at = new Date(NOW - int(0, 20) * 3_600_000);
  runRows.push({ id: id("run"), workspaceId: spikeProject.workspaceId, projectId: spikeProject.id, userId: spender.id, mode: "build", status: "done", credits: 25, model: "claude-fable-5-2", inputTokens: int(120_000, 180_000), outputTokens: int(12_000, 20_000), createdAt: at, finishedAt: new Date(at.getTime() + 120_000) });
}
await insertMany(projects, projectRows);
await insertMany(deploys, deployRows);
await insertMany(sites, siteRows);
await insertMany(scans, scanRows);
await insertMany(findings, findingRows);
await insertMany(fixes, fixRows);
await insertMany(aiRuns, runRows);

// ---------- waitlist, support, status, announcements, audit ----------

const sources = ["landing", "landing", "landing", "pricing", "blog", "twitter", "product_hunt", "mobile_app"];
const waitRows: (typeof waitlist.$inferInsert)[] = [];
for (let i = 0; i < 140; i++) {
  const person = chance(0.25) ? pick(people) : null;
  const email = person?.email ?? `${pick(FIRST)}.${pick(LAST)}.wl${i}@example.com`.toLowerCase().replace("ü", "u");
  if (waitRows.some((w) => w.email === email)) continue;
  waitRows.push({ id: id("wl"), email, source: pick(sources), userId: person?.id ?? null, createdAt: ago(int(0, 330)) });
}
await insertMany(waitlist, waitRows);

const subjects = ["Payment went through but plan still Free", "How do I connect my own domain?", "Launch Check stuck at 80%", "Can I get a GST invoice with my company name?", "AI fix PR failed on GitHub", "Refund request", "Team member cannot see projects", "Import from Lovable failed", "Question about Agency plan", "Site shows old version after publishing"];
await insertMany(
  supportTickets,
  Array.from({ length: 34 }, (_, i) => {
    const p = chance(0.8) ? pick(people) : null;
    const at = ago(int(0, 120));
    const undelivered = i < 2;
    return { id: id("tkt"), reference: `PB-${(4000 + i).toString()}`, userId: p?.id ?? null, workspaceId: p?.workspaceId ?? null, email: p?.email ?? `visitor${i}@example.com`, name: p?.name ?? "Website visitor", subject: pick(subjects), message: "Hi team, could you help with this? Thanks.", createdAt: at, sentAt: undelivered ? null : at, attempts: undelivered ? 5 : 1, lastError: undelivered ? "Support inbox refused the message" : null };
  }),
);

const admin = adminPeople[0]!;
const inc1 = id("inc");
const inc2 = id("inc");
await db.insert(statusIncidents).values([
  { id: inc1, title: "Launch Checks running slowly", impact: "minor", status: "resolved", components: ["launch_check"] as never, createdBy: admin.id, createdAt: ago(18), resolvedAt: new Date(ago(18).getTime() + 2 * 3_600_000) },
  { id: inc2, title: "Published sites not loading for some visitors", impact: "major", status: "resolved", components: ["sites"] as never, createdBy: admin.id, createdAt: ago(52), resolvedAt: new Date(ago(52).getTime() + 5 * 3_600_000) },
]);
await db.insert(statusUpdates).values([
  { id: id("upd"), incidentId: inc1, status: "investigating", body: "Checks are taking longer than usual. We are looking into it.", createdAt: ago(18) },
  { id: id("upd"), incidentId: inc1, status: "resolved", body: "A stuck worker was restarted. Checks are back to normal.", createdAt: new Date(ago(18).getTime() + 2 * 3_600_000) },
  { id: id("upd"), incidentId: inc2, status: "identified", body: "A certificate renewal failed for part of the network.", createdAt: ago(52) },
  { id: id("upd"), incidentId: inc2, status: "resolved", body: "Certificates renewed. All sites load again.", createdAt: new Date(ago(52).getTime() + 5 * 3_600_000) },
]);

const fans = people.filter((p) => userRows.find((u) => u.id === p.id)?.notificationPrefs?.product_news.email);
const ann = [
  { id: id("ann"), kind: "news" as const, audience: "all" as const, subject: "New: import from Bolt and v0", body: "You can now bring projects from Bolt and v0 into Pebblo.\n\nRun a Launch Check on them in one click.", recipients: fans.length, createdAt: ago(40) },
  { id: id("ann"), kind: "service" as const, audience: "paying" as const, subject: "Planned maintenance on Sunday", body: "Pebblo will be read-only for 20 minutes on Sunday at 02:00 IST while we upgrade the database.", recipients: paying.length, createdAt: ago(12) },
];
await db.insert(announcements).values(ann.map((a) => ({ ...a, createdBy: admin.id, createdByEmail: admin.email })));
await insertMany(announcementDeliveries, [
  ...fans.map((p) => ({ announcementId: ann[0]!.id, userId: p.id, email: p.email, name: p.name, attempts: 1, sentAt: ago(40) })),
  ...paying.map((p, i) => ({ announcementId: ann[1]!.id, userId: p.id, email: p.email, name: p.name, attempts: i < 2 ? 5 : 1, sentAt: i < 2 ? null : ago(12), lastError: i < 2 ? "Mailbox full" : null })),
]);

const auditRows: (typeof adminAudit.$inferInsert)[] = [];
const suspended = userRows.filter((u) => u.suspendedAt);
for (const u of suspended) auditRows.push({ id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "user.suspend", targetType: "user", targetId: u.id!, detail: { reason: u.suspendedReason }, ip: "127.0.0.1", createdAt: u.suspendedAt! });
for (const p of projectRows.filter((p) => p.takenDownAt)) auditRows.push({ id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "site.take_down", targetType: "site", targetId: p.id, detail: { reason: p.takenDownReason }, ip: "127.0.0.1", createdAt: p.takenDownAt! });
for (const s of subRows.filter((s) => s.plan !== "free" && !s.paidVia)) auditRows.push({ id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "workspace.comp_plan", targetType: "workspace", targetId: s.workspaceId, detail: { plan: "pro", reason: "Launch partner" }, ip: "127.0.0.1", createdAt: s.updatedAt as Date });
auditRows.push(
  { id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "incident.create", targetType: "incident", targetId: inc1, detail: { title: "Launch Checks running slowly" }, ip: "127.0.0.1", createdAt: ago(18) },
  { id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "incident.resolve", targetType: "incident", targetId: inc1, detail: { status: "resolved" }, ip: "127.0.0.1", createdAt: ago(18) },
  ...ann.map((a) => ({ id: id("aud"), actorId: admin.id, actorEmail: admin.email, action: "announcement.send", targetType: "announcement" as const, targetId: a.id, detail: { subject: a.subject, audience: a.audience, kind: a.kind, recipients: a.recipients }, ip: "127.0.0.1", createdAt: a.createdAt })),
);
await insertMany(adminAudit, auditRows);

await database.close();
console.log(
  [
    `Demo database ready in ${dir}`,
    `  ${people.length} customers (${owners.length} teams), ${paying.length} paying, ${orderRows.length} payments, ${projectRows.length} projects, ${scanRows.length} Launch Checks, ${runRows.length} AI runs, ${waitRows.length} waitlist sign-ups.`,
    `  Admin sign-in: ${admins.join(", ")} with the password you just chose.`,
    "Next: npm run dev:demo   (the API on the demo data; your normal data is untouched)",
  ].join("\n"),
);
