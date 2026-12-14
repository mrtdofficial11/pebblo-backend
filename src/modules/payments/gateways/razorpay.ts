import { GatewayError, type Gateway, type GatewayEvent, type SavedMethod } from "./types.ts";
import { hmacHex, header, sameHex } from "./sign.ts";

const TEN_YEARS_S = 10 * 365 * 86_400;

/**
 * Razorpay Orders + Checkout (UPI, cards, netbanking, wallets in Razorpay's own window), and recurring
 * payments on a saved card or UPI AutoPay mandate for automatic renewals.
 * Docs: https://razorpay.com/docs/payments/server-integration/
 * and https://razorpay.com/docs/payments/recurring-payments/ (cards and UPI).
 */
export function razorpayGateway(cfg: { fetch: typeof fetch; apiUrl: string; keyId: string; keySecret: string; webhookSecret?: string }): Gateway {
  const auth = `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString("base64")}`;
  type Body = Record<string, unknown> & { id?: string; error?: { description?: string; code?: string } };
  const call = async (path: string, method = "GET", body?: object): Promise<{ ok: boolean; status: number; body: Body }> => {
    const res = await cfg.fetch(`${cfg.apiUrl}${path}`, {
      method,
      headers: { authorization: auth, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Body };
  };
  const must = async (path: string, method = "GET", body?: object) => {
    const r = await call(path, method, body);
    if (!r.ok) throw new GatewayError(`Razorpay refused ${method} ${path.split("/")[1]}: ${r.body.error?.description ?? r.status}`);
    return r.body;
  };
  const signed = (orderId: string, paymentId: string, signature: string) => sameHex(hmacHex(cfg.keySecret, `${orderId}|${paymentId}`), signature);

  return {
    name: "razorpay",
    async create(order) {
      if (order.currency !== "INR") throw new GatewayError("Razorpay is used for INR payments only.");
      const r = await call("/orders", "POST", { amount: order.total * 100, currency: "INR", receipt: order.id, notes: { pebblo_order: order.id } });
      if (!r.ok || !r.body.id) throw new GatewayError(`Razorpay did not create the order: ${r.body.error?.description ?? r.status}`);
      return {
        providerOrderId: r.body.id,
        checkout: {
          kind: "razorpay",
          keyId: cfg.keyId,
          orderId: r.body.id,
          amount: order.total * 100,
          currency: "INR",
          name: "Pebblo",
          description: order.item,
          prefill: { ...(order.name ? { name: order.name } : {}), ...(order.email ? { email: order.email } : {}) },
        },
      };
    },
    /** Razorpay signs order_id|payment_id with the key secret when Checkout succeeds. */
    async verify(providerOrderId, proof) {
      const paymentId = proof.razorpay_payment_id;
      const signature = proof.razorpay_signature;
      if (!paymentId || !signature) return null;
      if (proof.razorpay_order_id && proof.razorpay_order_id !== providerOrderId) return null;
      return signed(providerOrderId, paymentId, signature) ? { paymentId } : null;
    },

    /**
     * A ₹1 authorisation payment that registers a card or UPI AutoPay mandate. The mandate's limit is
     * maxAmount; Indian rules let renewals up to ₹15,000 go through without the customer approving each one.
     */
    async setup(input) {
      if (input.currency !== "INR") throw new GatewayError("Razorpay mandates are in INR only.");
      const customer = await must("/customers", "POST", { name: input.name ?? "Pebblo customer", ...(input.email ? { email: input.email } : {}), fail_existing: "0", notes: { pebblo_ref: input.ref } });
      if (!customer.id) throw new GatewayError("Razorpay did not create the customer.");
      const order = await must("/orders", "POST", {
        amount: 100,
        currency: "INR",
        customer_id: customer.id,
        method: input.kind,
        receipt: input.ref,
        notes: { pebblo_autopay: input.ref },
        token: { max_amount: input.maxAmount * 100, expire_at: Math.floor(Date.now() / 1000) + TEN_YEARS_S, frequency: "as_presented" },
      });
      if (!order.id) throw new GatewayError("Razorpay did not create the mandate order.");
      return {
        setupId: order.id,
        customerId: customer.id,
        checkout: {
          kind: "razorpay",
          keyId: cfg.keyId,
          orderId: order.id,
          amount: 100,
          currency: "INR",
          name: "Pebblo",
          description: input.kind === "upi" ? "UPI AutoPay for renewals" : "Save card for renewals",
          prefill: { ...(input.name ? { name: input.name } : {}), ...(input.email ? { email: input.email } : {}) },
          customerId: customer.id,
          recurring: true,
        },
      };
    },
    async confirmSetup(setupId, proof, trusted) {
      const paymentId = proof.razorpay_payment_id;
      if (!paymentId) return null;
      if (!trusted && !(proof.razorpay_signature && signed(setupId, paymentId, proof.razorpay_signature))) return null;
      const pay = (await must(`/payments/${encodeURIComponent(paymentId)}`)) as {
        order_id?: string; status?: string; token_id?: string; customer_id?: string; email?: string; contact?: string; method?: string; vpa?: string; card?: { network?: string; last4?: string }; error_description?: string;
      };
      if (pay.order_id !== setupId) return null;
      if (pay.status === "failed") return { failed: pay.error_description ?? "The mandate was not approved." };
      if (!pay.token_id || !pay.customer_id) return null;
      const token = (await must(`/customers/${encodeURIComponent(pay.customer_id)}/tokens/${encodeURIComponent(pay.token_id)}`)) as { recurring_details?: { status?: string; failure_reason?: string } };
      const state = token.recurring_details?.status;
      if (state === "rejected" || state === "cancelled" || state === "paused") return { failed: token.recurring_details?.failure_reason ?? `The mandate was ${state}.` };
      const label = pay.method === "upi" ? `UPI AutoPay${pay.vpa ? ` (${pay.vpa})` : ""}` : `${pay.card?.network ?? "Card"} •••• ${pay.card?.last4 ?? "????"}`;
      const saved: SavedMethod = { customerId: pay.customer_id, methodId: pay.token_id, label, status: state === "confirmed" ? "active" : "pending" };
      if (pay.email) saved.email = pay.email;
      if (pay.contact) saved.contact = pay.contact;
      return saved;
    },
    /**
     * Creates an order and a recurring payment on the token. Razorpay sends the customer the pre-debit
     * notice and debits about a day later, so the result always arrives by webhook.
     */
    async charge(input) {
      const order = await must("/orders", "POST", { amount: input.total * 100, currency: "INR", payment_capture: true, receipt: input.id, notes: { pebblo_order: input.id } });
      if (!order.id) throw new GatewayError("Razorpay did not create the order.");
      if (!input.email || !input.contact) return { providerOrderId: order.id, failed: "The saved method has no email or phone number. Pay the renewal from Billing." };
      const r = await call("/payments/create/recurring", "POST", {
        email: input.email,
        contact: input.contact,
        amount: input.total * 100,
        currency: "INR",
        order_id: order.id,
        customer_id: input.customerId,
        token: input.methodId,
        recurring: true,
        description: input.item.slice(0, 50),
        notes: { pebblo_order: input.id },
        ...(input.kind === "upi" ? { method: "upi" } : {}),
      });
      if (r.ok) return { providerOrderId: order.id, pending: true };
      if (r.status >= 500) throw new GatewayError(`Razorpay did not take the recurring payment: ${r.status}`);
      return { providerOrderId: order.id, failed: r.body.error?.description ?? "Razorpay refused the automatic payment." };
    },
    /** UPI mandates are cancelled (deleting alone leaves the mandate running); card tokens are deleted. */
    async revoke(customerId, methodId, kind) {
      const path = `/customers/${encodeURIComponent(customerId)}/tokens/${encodeURIComponent(methodId)}`;
      const r = kind === "upi" ? await call(`${path}/cancel`, "PUT", {}) : await call(path, "DELETE");
      if (!r.ok && r.status !== 404 && r.status !== 400) throw new GatewayError(`Razorpay did not cancel the mandate: ${r.body.error?.description ?? r.status}`);
    },

    webhook(raw, headers): GatewayEvent {
      const sig = header(headers, "x-razorpay-signature");
      if (!cfg.webhookSecret || !sig || !sameHex(hmacHex(cfg.webhookSecret, raw), sig)) throw new GatewayError("Bad Razorpay webhook signature.");
      const ev = JSON.parse(raw.toString("utf8")) as {
        event: string;
        payload?: {
          order?: { entity?: { id?: string } };
          payment?: { entity?: { id?: string; order_id?: string; error_description?: string } };
          token?: { entity?: { id?: string; recurring_details?: { status?: string; failure_reason?: string } } };
        };
      };
      const pay = ev.payload?.payment?.entity;
      if (ev.event === "order.paid" || ev.event === "payment.captured") {
        const orderId = ev.payload?.order?.entity?.id ?? pay?.order_id;
        if (orderId && pay?.id) return { type: "paid", providerOrderId: orderId, paymentId: pay.id };
      }
      if (ev.event === "payment.failed" && pay?.order_id) return { type: "failed", providerOrderId: pay.order_id, reason: pay.error_description ?? "The payment failed." };
      const token = ev.payload?.token?.entity;
      if (ev.event.startsWith("token.") && token?.id) {
        const reason = token.recurring_details?.failure_reason;
        if (ev.event === "token.confirmed") return { type: "method", methodId: token.id, status: "active" };
        if (ev.event === "token.cancelled") return { type: "method", methodId: token.id, status: "removed" };
        if (ev.event === "token.rejected" || ev.event === "token.paused") return { type: "method", methodId: token.id, status: "failed", reason: reason ?? (ev.event === "token.paused" ? "The mandate was paused in the UPI app." : "The bank rejected the mandate.") };
      }
      return { type: "ignored" };
    },
  };
}
