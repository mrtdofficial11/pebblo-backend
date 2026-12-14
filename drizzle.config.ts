import { defineConfig } from "drizzle-kit";

/** `npm run db:generate` writes SQL migrations to ./drizzle from the schema files. */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  casing: "snake_case",
});
