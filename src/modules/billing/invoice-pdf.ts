import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { invoices, memberships, users, workspaces } from "../../db/schema/index.ts";
import { GST_STATES, stateCodeOf } from "../../config/gst-states.ts";
import type { Env } from "../../config/env.ts";
import { notFound } from "../../lib/errors.ts";
import { PdfPage, renderPdf } from "../../lib/pdf.ts";

type InvoiceRow = typeof invoices.$inferSelect;

/** How the GST on an INR invoice is split, from the seller's state and the place of supply. */
export function gstSplit(env: Pick<Env, "SELLER_GSTIN" | "SELLER_STATE">, billedTo: Record<string, string> | null) {
  const seller = env.SELLER_GSTIN?.slice(0, 2) ?? stateCodeOf(env.SELLER_STATE);
  // Place of supply: the buyer's GSTIN state, else the state in their address, else (no address on
  // record) the seller's own location, as the IGST Act says for services.
  const buyer = billedTo?.gstin?.slice(0, 2) ?? stateCodeOf(billedTo?.state) ?? seller;
  if (!seller || !buyer) return { kind: "gst" as const, placeOfSupply: buyer };
  return { kind: seller === buyer ? ("cgst_sgst" as const) : ("igst" as const), placeOfSupply: buyer };
}

const money = (amount: number, currency: "INR" | "USD") =>
  `${currency === "INR" ? "Rs." : "$"} ${amount.toLocaleString(currency === "INR" ? "en-IN" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const twoDigits = (n: number) => (n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]}${n % 10 ? `-${ONES[n % 10]}` : ""}`);
const threeDigits = (n: number) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : "", twoDigits(n % 100)].filter(Boolean).join(" ");

/** Whole amounts in words: Indian grouping (lakh, crore) for rupees, thousands and millions for dollars. */
export function amountInWords(amount: number, currency: "INR" | "USD") {
  let n = Math.round(amount);
  if (n === 0) return currency === "INR" ? "Rupees Zero Only" : "US Dollars Zero Only";
  const parts: string[] = [];
  if (currency === "INR") {
    for (const [size, name] of [[10_000_000, "Crore"], [100_000, "Lakh"], [1000, "Thousand"]] as const) {
      if (n >= size) {
        parts.push(`${size === 10_000_000 ? amountInWords(Math.floor(n / size), "INR").replace(/^Rupees | Only$/g, "") : twoDigits(Math.floor(n / size))} ${name}`);
        n %= size;
      }
    }
    if (n) parts.push(threeDigits(n));
    return `Rupees ${parts.join(" ")} Only`;
  }
  for (const [size, name] of [[1_000_000_000, "Billion"], [1_000_000, "Million"], [1000, "Thousand"]] as const) {
    if (n >= size) {
      parts.push(`${threeDigits(Math.floor(n / size))} ${name}`);
      n %= size;
    }
  }
  if (n) parts.push(threeDigits(n));
  return `US Dollars ${parts.join(" ")} Only`;
}

const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/**
 * Draws a GST invoice: "Tax Invoice" for INR with GST (CGST + SGST within the seller's state, IGST
 * across states), "Invoice" for USD exports. Built from the stored invoice row, so it is the same
 * every time it is downloaded.
 */
export function invoicePdf(env: Env, inv: InvoiceRow, fallback: { workspace: string; email?: string }) {
  const p = new PdfPage();
  const L = 48;
  const R = p.width - 48;
  const cur = inv.currency;
  const total = inv.total ?? inv.amount + inv.tax;
  const billed = inv.billedTo;
  const taxed = cur === "INR" && inv.tax > 0;
  const split = gstSplit(env, billed);
  const rate = inv.amount ? Math.round((inv.tax / inv.amount) * 1000) / 10 : 0;

  // Heading and seller.
  p.rect(0, 0, p.width, 6, { fill: 0.45 });
  p.text(L, 58, taxed ? "TAX INVOICE" : "INVOICE", { size: 20, bold: true });
  p.text(R, 50, inv.status === "paid" ? "PAID" : inv.status.toUpperCase(), { size: 12, bold: true, align: "right", gray: inv.status === "paid" ? 0.2 : 0.5 });

  let y = 92;
  p.text(L, y, env.SELLER_NAME, { size: 11, bold: true });
  y += 15;
  for (const line of (env.SELLER_ADDRESS ?? "").split("|").map((l) => l.trim()).filter(Boolean)) {
    p.text(L, y, line, { size: 9, gray: 0.25 });
    y += 12;
  }
  const sellerState = env.SELLER_GSTIN?.slice(0, 2) ?? stateCodeOf(env.SELLER_STATE);
  if (env.SELLER_GSTIN) (p.text(L, y, `GSTIN: ${env.SELLER_GSTIN}`, { size: 9, gray: 0.25 }), (y += 12));
  if (sellerState) (p.text(L, y, `State: ${GST_STATES[sellerState]} (${sellerState})`, { size: 9, gray: 0.25 }), (y += 12));
  const contact = env.SUPPORT_EMAIL ?? env.MAIL_REPLY_TO;
  if (contact) (p.text(L, y, contact, { size: 9, gray: 0.25 }), (y += 12));

  // Invoice facts, right column.
  let ry = 92;
  const fact = (label: string, value: string) => {
    p.text(R - 120, ry, label, { size: 9, gray: 0.4, align: "right" });
    p.text(R, ry, value, { size: 9, bold: true, align: "right" });
    ry += 14;
  };
  fact("Invoice number", inv.number);
  fact("Date", day(inv.createdAt));
  if (inv.orderId) fact("Order", inv.orderId);
  if (inv.paymentId) fact("Payment", inv.paymentId.length > 28 ? `${inv.paymentId.slice(0, 26)}…` : inv.paymentId);
  if (taxed && split.placeOfSupply) fact("Place of supply", `${GST_STATES[split.placeOfSupply] ?? split.placeOfSupply} (${split.placeOfSupply})`);

  // Bill to.
  y = Math.max(y, ry) + 18;
  p.line(L, y, R, y);
  y += 20;
  p.text(L, y, "BILL TO", { size: 8, bold: true, gray: 0.45 });
  y += 15;
  if (billed) {
    p.text(L, y, billed.company || billed.name || "", { size: 10, bold: true });
    y += 13;
    if (billed.company && billed.name) (p.text(L, y, billed.name, { size: 9 }), (y += 12));
    // Individuals in India may give only their state; print the address lines they did give.
    if (billed.address) y = p.paragraph(L, y, billed.address, 300, { size: 9 });
    const cityLine = [billed.city, billed.postalCode].filter(Boolean).join(" ");
    if (cityLine) (p.text(L, y, cityLine, { size: 9 }), (y += 12));
    p.text(L, y, [billed.state, billed.country].filter(Boolean).join(", "), { size: 9 });
    y += 12;
    if (billed.gstin) (p.text(L, y, `GSTIN: ${billed.gstin}`, { size: 9, bold: true }), (y += 12));
  } else {
    p.text(L, y, fallback.workspace, { size: 10, bold: true });
    y += 13;
    if (fallback.email) (p.text(L, y, fallback.email, { size: 9 }), (y += 12));
    p.text(L, y, "No billing details were saved when this invoice was issued.", { size: 8, gray: 0.45 });
    y += 12;
  }

  // Line items.
  y += 18;
  const colSac = R - 190;
  p.rect(L, y, R - L, 22, { fill: 0.94 });
  p.text(L + 8, y + 14.5, "Description", { size: 9, bold: true });
  p.text(colSac, y + 14.5, "SAC", { size: 9, bold: true });
  p.text(R - 8, y + 14.5, "Amount", { size: 9, bold: true, align: "right" });
  y += 22 + 16;
  const itemEnd = p.paragraph(L + 8, y, inv.item, colSac - L - 24, { size: 10 });
  p.text(colSac, y, env.INVOICE_SAC, { size: 10 });
  p.text(R - 8, y, money(inv.amount, cur), { size: 10, align: "right" });
  y = itemEnd + 4;
  p.line(L, y, R, y);

  // Totals.
  y += 18;
  const row = (label: string, value: string, bold = false) => {
    p.text(R - 150, y, label, { size: 9.5, bold, align: "right", gray: bold ? 0 : 0.3 });
    p.text(R - 8, y, value, { size: 9.5, bold, align: "right" });
    y += 16;
  };
  row(taxed ? "Taxable value" : "Subtotal", money(inv.amount, cur));
  if (taxed) {
    if (split.kind === "cgst_sgst") {
      const half = inv.tax / 2;
      row(`CGST @ ${rate / 2}%`, money(half, cur));
      row(`SGST @ ${rate / 2}%`, money(half, cur));
    } else row(`${split.kind === "igst" ? "IGST" : "GST"} @ ${rate}%`, money(inv.tax, cur));
  }
  p.line(R - 260, y - 6, R, y - 6);
  y += 4;
  row(inv.status === "paid" ? "Total paid" : "Total", money(total, cur), true);
  y += 4;
  y = p.paragraph(L, y, `Amount in words: ${amountInWords(total, cur)}`, R - L, { size: 9, gray: 0.25 });

  // Notes.
  y += 14;
  const notes: string[] = [];
  if (cur === "USD") notes.push(env.SELLER_LUT ? `Export of services. Supply meant for export under LUT (ARN ${env.SELLER_LUT}) without payment of IGST.` : "Export of services.");
  if (taxed && split.kind === "gst") notes.push("GST split into CGST, SGST or IGST is shown once the seller's state is set.");
  if (cur === "INR" && !taxed && !env.SELLER_GSTIN) notes.push("The seller is not registered under GST, so no GST is charged.");
  else if (cur === "INR") notes.push("Tax is not payable on reverse charge basis.");
  notes.push("All payments are final and are not refunded.");
  for (const note of notes) y = p.paragraph(L, y, note, R - L, { size: 8.5, gray: 0.4 });

  p.line(L, p.height - 60, R, p.height - 60);
  p.text(L, p.height - 44, "This is a computer-generated invoice and needs no signature.", { size: 8, gray: 0.5 });
  p.text(R, p.height - 44, inv.number, { size: 8, gray: 0.5, align: "right" });

  return renderPdf([p], { title: `Invoice ${inv.number}`, author: env.SELLER_NAME });
}

/** File name for an invoice number: SR/2026-27/00001 becomes SR-2026-27-00001.pdf. */
export const invoiceFileName = (number: string) => `${number.replace(/[^\w-]+/g, "-")}.pdf`;

/** Loads a workspace's invoice and draws it. */
export async function loadInvoicePdf(db: Db, env: Env, workspaceId: string, invoiceId: string) {
  const [inv] = await db.select().from(invoices).where(and(eq(invoices.id, invoiceId), eq(invoices.workspaceId, workspaceId))).limit(1);
  if (!inv) throw notFound("Invoice");
  const [ws] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  const [owner] = await db
    .select({ email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, "owner")))
    .limit(1);
  return { pdf: invoicePdf(env, inv, { workspace: ws?.name ?? "Workspace", ...(owner ? { email: owner.email } : {}) }), fileName: invoiceFileName(inv.number), number: inv.number };
}
