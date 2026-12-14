import type { Tx } from "../../db/client.ts";
import { emailOutbox, type Notice } from "../../db/schema/index.ts";
import { newId } from "../../lib/ids.ts";
import { notifyMembers } from "../notifications/service.ts";

/** Queues an email to the workspace owners. Queuing the same (kind, key) twice does nothing. */
export async function enqueue(tx: Tx, workspaceId: string, key: string, payload: Notice) {
  await tx.insert(emailOutbox).values({ id: newId("mail"), workspaceId, kind: payload.kind, key, payload }).onConflictDoNothing();
  // Billing problems also go in the bell of owners and admins, who can act on them.
  const bell = billingBell(payload);
  if (bell) await notifyMembers(tx, workspaceId, { kind: "billing", key: `${payload.kind}:${key}`, href: "/app/billing", roles: ["owner", "admin"], text: bell });
}

const plan = (p: string) => p.charAt(0).toUpperCase() + p.slice(1);
const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }).format(new Date(iso));

function billingBell(p: Notice): string | null {
  switch (p.kind) {
    case "renewal_due":
      return `Your ${plan(p.plan)} plan renewal is due. Pay by ${day(p.graceUntil)} to keep it.`;
    case "autopay_failed":
      return `The automatic renewal charge on ${p.method} did not go through. We will try again; you can also pay by hand before ${day(p.graceUntil)}.`;
    case "plan_ended":
      return p.reason === "unpaid"
        ? `Your ${plan(p.plan)} plan ended because the renewal was not paid. You are on Free now.`
        : p.reason === "pause_ended"
          ? `Your pause of ${plan(p.plan)} ended. You are on Free now; upgrade any time.`
          : `Your ${plan(p.plan)} plan has ended. You are on Free now.`;
    case "renewal_soon":
      return p.method ? `Your ${plan(p.plan)} plan renews on ${day(p.renewsAt)}. We will charge ${p.method}.` : `Your ${plan(p.plan)} plan renews on ${day(p.renewsAt)}. Pay before then to keep it.`;
    default:
      return null;
  }
}
