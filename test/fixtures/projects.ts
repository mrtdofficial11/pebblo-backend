/** A small app with one of each common mistake. Keys are fake but shaped like real ones. */
export const leakyApp = [
  {
    path: "index.html",
    content: `<!doctype html>
<html><head><title></title>
<script src="http://cdn.example.com/lib.js"></script></head>
<body><img src="/hero.png"><img src="/logo.png"><div id="root"></div></body></html>`,
  },
  {
    path: "src/lib/payments.ts",
    content: `import Razorpay from "razorpay";
export const razorpay = new Razorpay({
  key_id: "rzp_live_abcdefgh",
  key_secret: "Xy9TqLmN3pQr8sVw",
});
export const stripe = "sk_live_${"a".repeat(24)}";
`,
  },
  { path: ".env", content: "VITE_SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnop\n" },
  {
    path: "supabase/schema.sql",
    content: `create table public.orders (id uuid primary key, customer_id uuid, total int);
create table profiles (id uuid primary key);
alter table profiles enable row level security;
create policy "anyone" on profiles for update using (true);
`,
  },
  {
    path: "src/Admin.tsx",
    content: `export function Admin() {
  const ok = localStorage.getItem("isAdmin");
  localStorage.setItem("access_token", "x");
  return <div dangerouslySetInnerHTML={{ __html: note }} />;
}
const api = "http://localhost:3000/api";
`,
  },
  {
    path: "api/webhook.ts",
    content: `import Stripe from "stripe";
export async function POST(req) {
  const event = await req.json(); // stripe webhook
  if (event.type === "checkout.session.completed") markPaid(event);
}
app.post("/login", handler);
const order = { amount: req.body.amount };
`,
  },
  { path: "package.json", content: JSON.stringify({ dependencies: { next: "14.1.0", lodash: "^4.17.15", react: "^18.2.0" } }, null, 2) },
];

export const cleanApp = [
  {
    path: "index.html",
    content: `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<title>Glow Salon</title><meta name="description" content="Book a haircut in Pune.">
</head><body><img src="/hero.png" alt="Our salon"><div id="root"></div></body></html>`,
  },
  { path: "src/App.tsx", content: "export function App() {\n  return <h1>Glow Salon</h1>;\n}\n" },
  { path: "README.md", content: "Set RAZORPAY_KEY_SECRET in .env.example" },
  { path: ".env.example", content: "RAZORPAY_KEY_SECRET=your-secret-here\n" },
];
