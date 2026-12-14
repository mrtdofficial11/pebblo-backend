import { eq, sql } from "drizzle-orm";
import type { Tx } from "../../db/client.ts";
import { billingDetails, invoiceSeries, invoices } from "../../db/schema/index.ts";
import type { Currency } from "../../config/plans.ts";
import { newId } from "../../lib/ids.ts";

/** Indian financial year (April to March): 2026-27 for any date from 1 Apr 2026 to 31 Mar 2027. */
export function seriesFor(date: Date) {
  const y = date.getUTCMonth() >= 3 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return `SR/${y}-${String(y + 1).slice(2)}`;
}

/**
 * The next invoice number in the series, like SR/2026-27/00042. The upsert locks the series row until
 * the surrounding transaction ends, so two payments never get the same number and a rolled-back
 * payment leaves no gap.
 */
export async function nextInvoiceNumber(tx: Tx, date = new Date()) {
  const series = seriesFor(date);
  const [row] = await tx
    .insert(invoiceSeries)
    .values({ series, last: 1 })
    .onConflictDoUpdate({ target: invoiceSeries.series, set: { last: sql`${invoiceSeries.last} + 1` } })
    .returning({ last: invoiceSeries.last });
  return `${series}/${String(row!.last).padStart(5, "0")}`;
}

export async function writeInvoice(
  tx: Tx,
  workspaceId: string,
  input: { item: string; amount: number; tax?: number; currency: Currency; orderId?: string; paymentId?: string },
) {
  const [details] = await tx.select().from(billingDetails).where(eq(billingDetails.workspaceId, workspaceId)).limit(1);
  const billedTo = details
    ? Object.fromEntries(Object.entries({ name: details.name, company: details.company, gstin: details.gstin, address: details.address, city: details.city, postalCode: details.postalCode, state: details.state, country: details.country }).filter(([, v]) => v)) as Record<string, string>
    : null;
  const tax = input.tax ?? 0;
  const [inv] = await tx
    .insert(invoices)
    .values({
      id: newId("inv"),
      workspaceId,
      number: await nextInvoiceNumber(tx),
      item: input.item,
      amount: input.amount,
      tax,
      total: input.amount + tax,
      currency: input.currency,
      status: "paid",
      orderId: input.orderId ?? null,
      paymentId: input.paymentId ?? null,
      billedTo,
    })
    .returning();
  return inv!;
}
