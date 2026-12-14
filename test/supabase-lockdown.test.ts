import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

describe("Supabase Data API lockdown (migration 0023)", () => {
  it("takes table access away from anon and authenticated, now and for later tables", async () => {
    const pg = new PGlite();
    try {
      // What Supabase sets up before Pebblo's migrations run.
      await pg.exec(`
        create role anon nologin; create role authenticated nologin;
        alter default privileges in schema public grant all on tables to anon, authenticated;
        alter default privileges in schema public grant all on sequences to anon, authenticated;
      `);
      const can = async (role: string, table: string) =>
        (await pg.query<{ ok: boolean }>(`select has_table_privilege($1, $2, 'select') as ok`, [role, table])).rows[0]?.ok;
      await pg.exec("create table earlier_table (id int)");
      expect(await can("anon", "earlier_table")).toBe(true); // Supabase's default grant is in effect

      await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS });
      await pg.exec("create table later_table (id int)");
      for (const role of ["anon", "authenticated"]) {
        expect(await can(role, "users")).toBe(false);
        expect(await can(role, "subscriptions")).toBe(false);
        expect(await can(role, "earlier_table")).toBe(false);
        expect(await can(role, "later_table")).toBe(false);
      }
    } finally {
      await pg.close();
    }
  });
});
