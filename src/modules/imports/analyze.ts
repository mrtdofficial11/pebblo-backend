import type { CodeFile, Unzipped } from "./unzip.ts";

export type ImportResult = { framework: string; database: string; auth: string; payments: string; files: number; lines: number; found: string[] };

const NONE = "None found";

function packages(files: CodeFile[]) {
  const deps = new Map<string, string>();
  for (const f of files.filter((x) => /(^|\/)package\.json$/.test(x.path) && !x.path.includes("node_modules"))) {
    try {
      const pkg = JSON.parse(f.content) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      for (const [k, v] of Object.entries({ ...pkg.devDependencies, ...pkg.dependencies })) deps.set(k, v);
    } catch {
      /* not JSON; ignore */
    }
  }
  return deps;
}

const major = (v?: string) => v?.match(/\d+/)?.[0];
const where = (files: CodeFile[], re: RegExp) => files.find((f) => re.test(f.content))?.path;

/** What the app is built with, and the things Launch Check will look at closely. Plain heuristics. */
export function analyze(z: Unzipped): { result: ImportResult; details: string[] } {
  const { files } = z;
  const deps = packages(files);
  const has = (...names: string[]) => names.find((n) => deps.has(n));
  const py = files.find((f) => /(^|\/)(requirements\.txt|pyproject\.toml)$/.test(f.path))?.content ?? "";

  const base = has("next")
    ? `Next.js ${major(deps.get("next")) ?? ""}`.trim()
    : has("expo", "react-native")
      ? "Expo (React Native)"
      : has("nuxt")
        ? "Nuxt"
        : has("@sveltejs/kit")
          ? "SvelteKit"
          : has("astro")
            ? "Astro"
            : has("@angular/core")
              ? "Angular"
              : has("react")
                ? `React ${major(deps.get("react")) ?? ""}${has("vite") ? " + Vite" : ""}`.replace(/\s+\+/, " +").trim()
                : has("vue")
                  ? `Vue${has("vite") ? " + Vite" : ""}`
                  : has("svelte")
                    ? "Svelte"
                    : has("express", "fastify", "hono")
                      ? `Node.js (${has("express", "fastify", "hono")})`
                      : /django/i.test(py)
                        ? "Python (Django)"
                        : /flask/i.test(py)
                          ? "Python (Flask)"
                          : files.some((f) => f.path.endsWith(".html"))
                            ? "Static HTML"
                            : "Not detected";
  const extras = [files.some((f) => /(^|\/)tsconfig\.json$/.test(f.path)) && "TypeScript", has("tailwindcss") && "Tailwind CSS"].filter(Boolean);
  const framework = [base, ...extras].join(", ");

  const database = has("@supabase/supabase-js", "@supabase/ssr")
    ? "Supabase (Postgres)"
    : has("firebase", "firebase-admin")
      ? "Firebase"
      : has("@prisma/client", "prisma")
        ? "Prisma"
        : has("mongoose", "mongodb")
          ? "MongoDB"
          : has("drizzle-orm")
            ? "Drizzle"
            : has("pg", "postgres", "mysql2")
              ? "SQL database"
              : NONE;

  const auth = has("@clerk/nextjs", "@clerk/clerk-react", "@clerk/clerk-js")
    ? "Clerk"
    : has("next-auth", "@auth/core")
      ? "Auth.js"
      : database.startsWith("Supabase") && where(files, /\.auth\.(signIn|signUp|getUser|getSession|onAuthStateChange)/)
        ? "Supabase Auth"
        : database === "Firebase" && where(files, /firebase\/auth|getAuth\(/)
          ? "Firebase Auth"
          : has("@auth0/auth0-react", "@auth0/nextjs-auth0")
            ? "Auth0"
            : NONE;

  const payNames: [string, string][] = [["razorpay", "Razorpay"], ["stripe", "Stripe"], ["@stripe/stripe-js", "Stripe"], ["cashfree-pg", "Cashfree"], ["@paypal/react-paypal-js", "PayPal"], ["@lemonsqueezy/lemonsqueezy.js", "Lemon Squeezy"]];
  const pays = [...new Set(payNames.filter(([n]) => deps.has(n)).map(([, label]) => label))];
  if (!pays.length && where(files, /checkout\.razorpay\.com/)) pays.push("Razorpay");
  const payments = pays.join(", ") || NONE;

  const found: string[] = [];
  const supa = where(files, /createClient\(/);
  if (database.startsWith("Supabase") && supa) found.push(`Supabase client in ${supa}`);
  for (const p of pays) {
    // Point at code that uses it, not the package list or docs.
    const file = where(files.filter((f) => !/(^|\/)package\.json$|\.(md|txt|lock)$/i.test(f.path)), new RegExp(p, "i"));
    if (file) found.push(`${p} code in ${file}`);
  }
  const webhooks = files.filter((f) => /webhook/i.test(f.path)).map((f) => f.path);
  if (webhooks.length) found.push(`Payment or webhook handler${webhooks.length > 1 ? "s" : ""}: ${webhooks.slice(0, 3).join(", ")}`);
  const admin = files.find((f) => /(^|\/)admin(\/|\.|$)|Admin\.(t|j)sx?$/.test(f.path));
  if (admin) found.push(`An admin area at ${admin.path}`);
  const envs = files.filter((f) => /(^|\/)\.env(\.[\w-]+)?$/.test(f.path) && !/\.(example|sample|template)$/.test(f.path)).map((f) => f.path);
  if (envs.length) found.push(`Environment file${envs.length > 1 ? "s" : ""} in the code: ${envs.join(", ")}`);
  const tables = [...new Set(files.filter((f) => f.path.endsWith(".sql")).flatMap((f) => [...f.content.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\.)?"?(\w+)"?/gi)].map((m) => m[1]!)))];
  if (tables.length) found.push(`${tables.length} table${tables.length > 1 ? "s" : ""}: ${tables.slice(0, 6).join(", ")}${tables.length > 6 ? "…" : ""}`);

  if (!found.length) found.push("Nothing stood out: no secrets files, admin pages, payment code or database tables. The Launch Check looks deeper.");

  const lines = files.reduce((n, f) => n + (f.content ? f.content.split("\n").length : 0), 0);
  const skippedBits = [
    z.skipped.folders.size ? `Skipped ${[...z.skipped.folders].slice(0, 3).join(", ")}${z.skipped.folders.size > 3 ? " and more" : ""}.` : "",
    z.skipped.binary ? `${z.skipped.binary} images or other non-text files left out.` : "",
    z.skipped.large ? `${z.skipped.large} very large files left out.` : "",
  ].filter(Boolean);
  const envExamples = files.filter((f) => /\.env\.(example|sample|template)$/.test(f.path)).length;

  const details = [
    `Read ${files.length} files (${lines.toLocaleString("en-IN")} lines). ${skippedBits.join(" ")}`.trim(),
    `Found: ${framework}.`,
    database === NONE && auth === NONE ? "No database or sign-in library found." : `Found: ${database}${auth !== NONE ? `, ${auth}` : ""}.`,
    payments === NONE ? "No payment code found." : `Found: ${payments}${webhooks.length ? ` and ${webhooks.length} webhook file${webhooks.length > 1 ? "s" : ""}` : ""}.`,
    envs.length ? `Found ${envs.join(", ")}${envExamples ? ` and ${envExamples} example file${envExamples > 1 ? "s" : ""}` : ""}.` : envExamples ? `Found ${envExamples} example environment file${envExamples > 1 ? "s" : ""}, no real ones.` : "No environment files found.",
    "Ready to run the Launch Check: secrets, database rules, sign-in, payments, headers, rate limits, packages, deploy and store readiness.",
  ];
  return { result: { framework, database, auth, payments, files: files.length, lines, found }, details };
}
