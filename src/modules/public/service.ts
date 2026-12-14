import { and, eq } from "drizzle-orm";
import { supportTickets, waitlist } from "../../db/schema/index.ts";
import { newId } from "../../lib/ids.ts";
import type { AppContext } from "../../plugins/context.ts";
import { deliverTicket, reference } from "../support/service.ts";

/**
 * The contact form on the marketing site. It becomes a support ticket with no account, so it reaches
 * the same inbox (SUPPORT_EMAIL), with the same retries and the "not delivered" alert. No email goes to
 * the address typed in: anyone could type someone else's, so the reference is shown on screen instead.
 */
export async function contact(ctx: AppContext, input: { name: string; email: string; message: string; page?: string }) {
  const id = newId("tkt");
  const ref = reference();
  await ctx.db.insert(supportTickets).values({
    id,
    reference: ref,
    email: input.email,
    name: input.name,
    subject: `Contact form: ${input.message.split("\n")[0]!.slice(0, 60)}`,
    message: `${input.message}\n\n(Sent from the contact form${input.page ? ` on ${input.page}` : ""}. The email address was not verified.)`,
  });
  await deliverTicket(ctx, id);
  return { ticketId: ref };
}

/**
 * Adds an address to the waitlist (the same table as the import-source waitlist; marketing-site rows have
 * sources starting "site:"). Joining twice is fine and answers the same, so it reveals nothing.
 */
export async function joinWaitlist(ctx: AppContext, email: string, form: string) {
  const address = email.trim().toLowerCase();
  const source = `site:${form}`;
  const [already] = await ctx.db.select({ id: waitlist.id }).from(waitlist).where(and(eq(waitlist.email, address), eq(waitlist.source, source))).limit(1);
  if (!already) await ctx.db.insert(waitlist).values({ id: newId("wl"), source, email: address });
  return { ok: true as const };
}
