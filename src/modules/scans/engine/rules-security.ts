import { SECRET_PATTERNS, grep, isClient, isExample, isScript, isServer, isTest, isText, lineAt, snippetAt } from "./helpers.ts";
import type { Match, Rule } from "./types.ts";

/** Groups 0-3: secrets, database rules, login protection, payments. */
export const securityRules: Rule[] = [
  {
    key: "secret-in-code",
    group: 0,
    category: "secrets",
    severity: (m) => SECRET_PATTERNS.find((p) => p.name === m.subject)?.severity ?? "critical",
    title: (m) => `${cap(m.subject ?? "Secret key")} found in ${m.file}`,
    explanation: (m) =>
      m.file && isServer(m.file)
        ? `A ${m.subject} is written directly in your server code. Anyone who can read the code, including anyone with access to the repository, has the key.`
        : `A ${m.subject} is written in your app's code, so it can end up in every visitor's browser.`,
    why: "With the key, someone else can use the service as you: spend your money, read your customers' data or change it.",
    howToFix: "Move the key to an environment variable (Settings > Secrets), read it only on the server, and create a new key in the provider's dashboard because the old one has been exposed.",
    find: ({ files }) =>
      SECRET_PATTERNS.flatMap((p) =>
        grep(files, p.re, (f) => isText(f) && !isExample(f) && !isTest(f)).map((m) => ({ ...m, subject: p.name, key: `${p.name}:${m.key}` })),
      ),
  },
  {
    key: "env-file-committed",
    group: 0,
    category: "secrets",
    severity: "high",
    title: (m) => `${m.file} with real values is part of the project`,
    explanation: "An environment file with filled-in keys is saved with your code instead of being kept private.",
    why: "Environment files are meant to stay off the internet. Anyone who gets a copy of the project gets every key in it.",
    howToFix: "Delete the file from the project, add .env to .gitignore, keep the values in Settings > Secrets, and replace any keys that were in it.",
    find: ({ files }) =>
      files
        .filter((f) => /(^|\/)\.env(\.[a-z]+)?$/i.test(f.path) && !isExample(f.path))
        .filter((f) => /^[A-Z0-9_]+\s*=\s*\S{6,}/m.test(f.content))
        .map((f) => ({ file: f.path, line: 1, snippet: snippetAt(f.content, 1), key: f.path })),
  },
  {
    key: "service-role-in-browser",
    group: 0,
    category: "secrets",
    severity: "critical",
    title: () => "Supabase service role key is sent to the browser",
    explanation: "The service role key is given a public name (VITE_, NEXT_PUBLIC_ or REACT_APP_), so it is built into the code every visitor downloads.",
    why: "The service role key skips every database rule. With it, anyone can read, change or delete all of your data.",
    howToFix: "Rename it without the public prefix, use it only in server functions, and roll the key in Supabase (Settings > API).",
    find: ({ files }) => grep(files, /\b(?:VITE|NEXT_PUBLIC|REACT_APP|PUBLIC|EXPO_PUBLIC)_\w*SERVICE_ROLE\w*/, (p) => isText(p) && !isExample(p)),
  },
  {
    key: "rls-off",
    group: 1,
    category: "database",
    severity: "critical",
    title: (m) => `Row-level security is off on table '${m.subject}'`,
    explanation: (m) => `The ${m.subject} table has no row-level security, so anyone with your public Supabase key can read and change it.`,
    why: "Your public key ships in the page source. Without row-level security, it opens every row in the table to anyone.",
    howToFix: (m) => `Add "alter table ${m.subject} enable row level security;" and policies that let each person see and change only their own rows.`,
    find: ({ files }) => {
      const sql = files.filter((f) => /\.sql$/i.test(f.path));
      const all = sql.map((f) => f.content.toLowerCase()).join("\n");
      const out: Match[] = [];
      for (const f of sql) {
        const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?((?:public\.)?"?[a-z_][a-z0-9_]*"?)/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(f.content))) {
          const table = m[1]!.replace(/"/g, "").replace(/^public\./i, "");
          const enabled = new RegExp(`alter\\s+table\\s+(?:only\\s+)?(?:public\\.)?"?${table}"?\\s+enable\\s+row\\s+level\\s+security`, "i").test(all);
          const disabled = new RegExp(`alter\\s+table\\s+(?:public\\.)?"?${table}"?\\s+disable\\s+row\\s+level\\s+security`, "i").test(all);
          if (!enabled || disabled) {
            const line = lineAt(f.content, m.index);
            out.push({ file: f.path, line, snippet: snippetAt(f.content, line), subject: table, key: table });
          }
        }
      }
      return out;
    },
  },
  {
    key: "open-policy",
    group: 1,
    category: "database",
    severity: "high",
    title: () => "A database rule lets anyone change data",
    explanation: "A row-level security policy for changing data uses \"true\", which allows every request, signed in or not.",
    why: "Anyone can edit or delete rows in this table, including other customers' records.",
    howToFix: "Replace \"true\" with a check on the signed-in user, for example \"auth.uid() = user_id\".",
    find: ({ files }) =>
      grep(files, /create\s+policy[\s\S]{0,200}?for\s+(?:update|delete|insert|all)[\s\S]{0,120}?(?:using|with\s+check)\s*\(\s*true\s*\)/i, (p) => /\.sql$/i.test(p)),
  },
  {
    key: "firebase-open-rules",
    group: 1,
    category: "database",
    severity: "critical",
    title: () => "Firebase rules let anyone read and write",
    explanation: "Your Firebase security rules allow every request without checking who is asking.",
    why: "Anyone on the internet can read, change or delete everything in that database or storage bucket.",
    howToFix: "Require a signed-in user (request.auth != null) and limit each person to their own documents.",
    find: ({ files }) => grep(files, /allow\s+(?:read\s*,\s*write|write\s*,\s*read|write|read)\s*:\s*if\s+true/i, (p) => /\.rules$|firestore|storage|database\.json/i.test(p)),
  },
  {
    key: "admin-check-in-browser",
    group: 2,
    category: "login",
    severity: "high",
    title: () => "Admin access is decided in the browser",
    explanation: "The app decides who is an admin with a value kept in the browser (local storage or a hard-coded flag).",
    why: "Anyone can change browser storage in a few seconds and give themselves admin access.",
    howToFix: "Store roles in your database and check them on the server or in database rules before showing or changing admin data.",
    find: ({ files }) =>
      grep(files, /(?:localStorage|sessionStorage)\.getItem\(\s*["'`](?:is_?admin|role|user_?role)["'`]\s*\)|\bisAdmin\s*=\s*true\b/i, isClient),
  },
  {
    key: "hardcoded-password",
    group: 2,
    category: "login",
    severity: "high",
    title: (m) => `Password written in ${m.file}`,
    explanation: "A password is compared against text written in the code.",
    why: "Everyone who can see the code (or the browser's copy of it) can read the password and sign in.",
    howToFix: "Use your login provider (for example Supabase Auth) instead of a fixed password, and remove the password from the code.",
    find: ({ files }) => grep(files, /\bpassword\s*(?:===?|!==?)\s*["'`][^"'`\s]{3,}["'`]|["'`][^"'`\s]{3,}["'`]\s*(?:===?|!==?)\s*password\b/i, (p) => isText(p) && !isTest(p) && !isExample(p)),
  },
  {
    key: "token-in-localstorage",
    group: 2,
    category: "login",
    severity: "medium",
    title: () => "Sign-in token kept in local storage",
    explanation: "The app saves a sign-in token in local storage, where any script on the page can read it.",
    why: "If any script on the page is compromised, it can copy the token and sign in as your customer.",
    howToFix: "Let your login provider manage the session (for example an httpOnly cookie) instead of storing tokens yourself.",
    find: ({ files }) => grep(files, /localStorage\.setItem\(\s*["'`][^"'`]*(?:token|jwt|access|session)[^"'`]*["'`]/i, isClient),
  },
  {
    key: "webhook-unverified",
    group: 3,
    category: "payments",
    severity: "critical",
    title: (m) => `Payment webhook in ${m.file} does not check the signature`,
    explanation: "This payment webhook accepts messages without checking they really come from Razorpay or Stripe.",
    why: "Anyone can send a fake \"payment succeeded\" message and get orders marked as paid without paying.",
    howToFix: "Verify the signature header (Razorpay: validateWebhookSignature with your webhook secret; Stripe: stripe.webhooks.constructEvent) before trusting the message.",
    find: ({ files }) =>
      files
        .filter((f) => isScript(f.path) && /webhook/i.test(f.path + f.content) && /razorpay|stripe/i.test(f.content) && /(req|request)\.(body|json\(\))|await\s+req\.json/.test(f.content))
        .filter((f) => !/constructEvent|validateWebhookSignature|createHmac|verifyWebhook|x-razorpay-signature|stripe-signature/i.test(f.content))
        .map((f) => {
          const i = Math.max(0, f.content.search(/webhook/i));
          const line = lineAt(f.content, i);
          return { file: f.path, line, snippet: snippetAt(f.content, line), key: f.path };
        }),
  },
  {
    key: "price-from-client",
    group: 3,
    category: "payments",
    severity: "high",
    title: () => "The price comes from the browser",
    explanation: "The amount charged is read from the request the browser sends, instead of being looked up on the server.",
    why: "Anyone can edit the request and pay ₹1 for any order.",
    howToFix: "Send only the product and quantity from the browser, and look up the price in your database on the server.",
    find: ({ files }) => grep(files, /\bamount\s*:\s*(?:req|request|ctx\.request)\.body\.\w*|\bamount\s*:\s*body\.(?:amount|price|total)\b/, isScript),
  },
];

function cap(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
