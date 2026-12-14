/**
 * Database backups by hand. In the Docker image: node dist/ops/backup-cli.js <command>
 *   backup                       take a backup now
 *   list                         list backups in storage, newest first
 *   verify [key|latest]          restore into a throwaway database on the same server, check it, drop it
 *   restore <key|latest> --yes   replace the database at DATABASE_URL (or --into <url>) with a backup
 */
import pg from "pg";
import { loadEnv } from "../config/env.ts";
import { openDatabase } from "../db/client.ts";
import { backupDatabase, backupStorage, backupTime, PREFIX, restoreBackup } from "./backup.ts";

const env = loadEnv();
const storage = backupStorage(env);
const [command = "help", ...rest] = process.argv.slice(2);
const flag = (name: string) => rest.includes(`--${name}`);
const option = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const size = (n: number) => (n > 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

async function pick(which: string | undefined) {
  const all = await storage.list(PREFIX);
  if (!all.length) throw new Error("There are no backups in storage yet.");
  if (!which || which === "latest") return all.at(-1)!.key;
  if (!all.some((b) => b.key === which)) throw new Error(`No backup called ${which}. Run "list" to see them.`);
  return which;
}

/** pg_restore here is version 17; it cannot restore into older servers. Say so before starting. */
async function checkServer(url: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const v = Number((await c.query("show server_version_num")).rows[0].server_version_num);
    if (v < 170000) throw new Error(`The target server runs PostgreSQL ${Math.floor(v / 10000)}. Restores need PostgreSQL 17 or newer (the version the backup tools are built for).`);
  } finally {
    await c.end();
  }
}

/** A URL for another database on the same server. */
const withDatabase = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

async function main() {
  if (command === "backup") {
    const database = await openDatabase({ url: env.DATABASE_URL });
    try {
      console.log(`Backed up to ${await backupDatabase({ db: database.db, env, storage })}`);
    } finally {
      await database.close();
    }
  } else if (command === "list") {
    const all = (await storage.list(PREFIX)).reverse();
    if (!all.length) console.log("No backups yet.");
    for (const b of all) console.log(`${b.key}  ${size(b.bytes)}  ${backupTime(b.key)?.toISOString() ?? ""}`);
  } else if (command === "verify") {
    if (!env.DATABASE_URL) throw new Error("Set DATABASE_URL: verify restores into a new database on that server.");
    const key = await pick(rest[0]);
    await checkServer(env.DATABASE_URL);
    const name = `pebblo_verify_${Date.now()}`;
    const admin = new pg.Client({ connectionString: env.DATABASE_URL });
    await admin.connect();
    await admin.query(`create database ${name}`);
    try {
      const url = withDatabase(env.DATABASE_URL, name);
      await restoreBackup({ storage, key, url, encryptionKey: env.BACKUP_ENCRYPTION_KEY });
      const check = new pg.Client({ connectionString: url });
      await check.connect();
      try {
        const q = async (sql: string) => Number((await check.query(sql)).rows[0].n);
        const counts = {
          migrations: await q("select count(*) as n from drizzle.__drizzle_migrations"),
          users: await q("select count(*) as n from users"),
          workspaces: await q("select count(*) as n from workspaces"),
          projects: await q("select count(*) as n from projects"),
          invoices: await q("select count(*) as n from invoices"),
        };
        if (!counts.migrations || !counts.workspaces) throw new Error(`The restored database looks empty: ${JSON.stringify(counts)}`);
        console.log(`Restore check passed for ${key}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")}`);
      } finally {
        await check.end();
      }
    } finally {
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  } else if (command === "restore") {
    const into = option("into") ?? env.DATABASE_URL;
    if (!into) throw new Error("Set DATABASE_URL or pass --into <url>.");
    const key = await pick(rest.find((a) => !a.startsWith("--") && a !== option("into")));
    if (!flag("yes")) {
      console.log(`This replaces every table in ${new URL(into).pathname.slice(1)} on ${new URL(into).host} with ${key}.`);
      console.log("Stop the API first, then run again with --yes.");
      process.exitCode = 1;
      return;
    }
    await checkServer(into);
    await restoreBackup({ storage, key, url: into, encryptionKey: env.BACKUP_ENCRYPTION_KEY });
    console.log(`Restored ${key}. Start the API again; run migrations first if the backup is older than this release.`);
  } else {
    console.log("Commands: backup, list, verify [key|latest], restore <key|latest> --yes [--into <url>]");
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
