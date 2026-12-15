/**
 * `npm run dev:demo`: the API on the admin console demo database (.data/admin-demo, made by `npm run demo:admin`)
 * instead of your normal development data. Only for local development.
 */
process.env.PGLITE_DIR = process.env.ADMIN_DEMO_DIR || ".data/admin-demo";
if (process.env.DATABASE_URL?.trim()) {
  console.error("dev:demo uses the embedded demo database. Remove DATABASE_URL from .env (or run `npm run dev`).");
  process.exit(1);
}
await import("./server.ts");
