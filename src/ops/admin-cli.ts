/**
 * Moderation by hand. In the Docker image: node dist/ops/admin-cli.js <command>   (locally: npm run admin -- <command>)
 *   site <address|project-id>                          who owns a published site, and whether it is taken down
 *   takedown <address|project-id> --reason "…"         stop serving it, block republishing, email the owners
 *   restore <address|project-id>                       undo a takedown (republish to make it live again)
 *   suspend <email> --reason "…" [--sites]             sign them out, block sign-in; --sites also takes down
 *                                                      every site in the workspaces they own
 *   unsuspend <email>                                  let them sign in again (sites stay down until restored)
 *   create-admin <email> [--name "…"]                  make (or update) an account with a confirmed email and a
 *                                                      password you type (hidden), for the admin console. The email
 *                                                      must also be in ADMIN_EMAILS.
 * An address can be name.<SITES_DOMAIN>, a custom domain or a full URL. Pass --quiet to takedown to skip the email.
 */
import { buildApp } from "../app.ts";
import { loadEnv } from "../config/env.ts";
import { openDatabase } from "../db/client.ts";
import { eq } from "drizzle-orm";
import { users } from "../db/schema/index.ts";
import { newId } from "../lib/ids.ts";
import { askHidden } from "./prompt.ts";
import { hashPassword } from "../lib/password.ts";
import { password as passwordRule } from "../modules/auth/schemas.ts";
import { createPersonalWorkspace } from "../modules/workspaces/bootstrap.ts";
import { findProject, restoreSite, suspendUser, takeDownSite, unsuspendUser } from "../modules/moderation/service.ts";

const env = loadEnv();
const [command = "help", target, ...rest] = process.argv.slice(2);
const option = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const flag = (name: string) => rest.includes(`--${name}`);

const usage = () => {
  console.log("Commands: site <address|id> · takedown <address|id> --reason \"…\" [--quiet] · restore <address|id> · suspend <email> --reason \"…\" [--sites] · unsuspend <email> · create-admin <email> [--name \"…\"]");
};

if (command === "help" || !target) {
  usage();
  process.exit(command === "help" ? 0 : 1);
}

const database = await openDatabase({ url: env.DATABASE_URL, dataDir: env.PGLITE_DIR });
// The embedded development database sets itself up, as the dev server does.
if (!env.DATABASE_URL) await database.migrate();
const app = await buildApp({ env, db: database.db, logger: false, rateLimit: false });
const ctx = app.ctx;
const reason = () => {
  const r = option("reason")?.trim();
  if (!r) throw new Error('Give a --reason "…"; it is emailed to the people affected.');
  return r;
};

try {
  switch (command) {
    case "site": {
      const f = await findProject(ctx, target);
      console.log(`${f.project.name} (${f.project.id})  ${f.project.liveUrl ?? "not published"}`);
      console.log(`Workspace: ${f.workspace} (${f.workspaceId})`);
      console.log(`Owners and admins: ${f.owners.map((o) => `${o.name} <${o.email}>`).join(", ") || "none"}`);
      console.log(f.project.takenDownAt ? `TAKEN DOWN ${f.project.takenDownAt.toISOString()}: ${f.project.takenDownReason}` : "Not taken down");
      break;
    }
    case "takedown": {
      const f = await takeDownSite(ctx, target, reason(), { notify: !flag("quiet") });
      console.log(`Taken down: ${f.project.name} (${f.project.liveUrl ?? f.project.id}).${flag("quiet") ? "" : ` Emailed ${f.owners.length} owner(s)/admin(s).`} Other servers stop serving it within 30 seconds.`);
      break;
    }
    case "restore": {
      const f = await restoreSite(ctx, target);
      console.log(`Restored: ${f.project.name}. Its last published version is served again.`);
      break;
    }
    case "suspend": {
      const r = await suspendUser(ctx, target, reason(), { sites: flag("sites") });
      console.log(`Suspended ${r.user.email}; signed out everywhere.${r.takenDown.length ? ` Took down: ${r.takenDown.join(", ")}` : ""}`);
      break;
    }
    case "unsuspend": {
      const u = await unsuspendUser(ctx, target);
      console.log(`${u.email} can sign in again. Restore any sites separately.`);
      break;
    }
    case "create-admin": {
      const email = target.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("That is not an email address.");
      const pw = await askHidden("Password (hidden, at least 8 characters): ");
      const checked = passwordRule.safeParse(pw);
      if (!checked.success) throw new Error(checked.error.issues[0]?.message ?? "Password not accepted.");
      if ((await askHidden("Same password again: ")) !== pw) throw new Error("The passwords do not match. Nothing was changed.");
      const passwordHash = await hashPassword(pw);
      const [existing] = await ctx.db.select().from(users).where(eq(users.email, email)).limit(1);
      if (existing) {
        await ctx.db.update(users).set({ passwordHash, emailVerified: true }).where(eq(users.id, existing.id));
        console.log(`Updated ${email}: new password, email confirmed.`);
      } else {
        const name = option("name")?.trim() || email.split("@")[0]!;
        await ctx.db.transaction(async (tx) => {
          const [u] = await tx.insert(users).values({ id: newId("usr"), email, name, passwordHash, emailVerified: true }).returning();
          await createPersonalWorkspace(tx, u!);
        });
        console.log(`Created ${email} (email confirmed) with a personal workspace.`);
      }
      if (!env.ADMIN_EMAILS.includes(email)) console.log(`Note: ${email} is not in ADMIN_EMAILS yet. Add it to .env and restart the API.`);
      if (env.NODE_ENV === "production") console.log("Turn on two-factor sign-in for this account (Settings → Security): the console needs it in production.");
      break;
    }
    default:
      usage();
      process.exitCode = 1;
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await app.close();
  await database.close();
}
