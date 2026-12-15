import { loadEnv } from "../config/env.ts";
import { openDatabase } from "./client.ts";

/** `npm run db:migrate`: apply pending migrations from ./drizzle, then exit. */
const env = loadEnv();
const database = await openDatabase({ url: env.DATABASE_URL, dataDir: env.PGLITE_DIR });
await database.migrate();
await database.close();
console.log("Migrations applied.");
