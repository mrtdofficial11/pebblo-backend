import { GatewayError, type Gateway, type GatewayEvent } from "./types.ts";
import { hmacHex, header, sameHex } from "./sign.ts";

/**
 * Stripe Checkout (hosted page). The browser goes to Stripe and comes back to the app.
 * Saved cards for automatic renewals: a Checkout session in setup mode, then off-session PaymentIntents.
 * Docs: https://docs.stripe.com/checkout/quickstart, https://docs.stripe.com/payments/save-and-reuse
 * and https://docs.stripe.com/webhooks#verify-manually
 */
export function stripeGateway(cfg: { fetch: typeof fetch; apiUrl: string; secretKey: string; webhookSecret?: string; appOrigin: string }): Gateway {
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await cfg.fetch(`${cfg.apiUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${cfg.secretKey}`, ...(init.body ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...init.headers },
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { message?: string } };
    if (!res.ok) throw new GatewayError(`Stripe refused the request: ${body.error?.message ?? res.status}`);
    return body;
  };
  return {
    name: "stripe",
    async create(order) {
      const back = `${cfg.appOrigin}/app/billing/checkout?order=${order.id}`;
      const form = new URLSearchParams({
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": order.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": String(order.total * 100),
        "line_items[0][price_data][product_data][name]": order.item,
        success_url: `${back}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${back}&cancelled=1`,
        client_reference_id: order.id,
        "metadata[pebblo_order]": order.id,
        ...(order.email ? { customer_email: order.email } : {}),
      });
      const s = await call("/checkout/sessions", { method: "POST", body: form, headers: { "idempotency-key": order.id } });
      if (typeof s.id !== "string" || typeof s.url !== "string") throw new GatewayError("Stripe did not return a checkout page.");
      return { providerOrderId: s.id, checkout: { kind: "stripe", url: s.url } };
    },
    async setup(input) {
      const customer = await call("/customers", {
        method: "POST",
        body: new URLSearchParams({ ...(input.email ? { email: input.email } : {}), ...(input.name ? { name: input.name } : {}), "metadata[pebblo_ref]": input.ref }),
        headers: { "idempotency-key": `cus_${input.ref}` },
      });
      if (typeof customer.id !== "string") throw new GatewayError("Stripe did not create the customer.");
      const back = `${cfg.appOrigin}/app/billing?autopay=${input.ref}`;
      const s = await call("/checkout/sessions", {
        method: "POST",
        body: new URLSearchParams({
          mode: "setup",
          customer: customer.id,
          currency: input.currency.toLowerCase(),
          "payment_method_types[0]": "card",
          success_url: `${back}&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${back}&cancelled=1`,
          client_reference_id: input.ref,
          "metadata[pebblo_autopay]": input.ref,
        }),
        headers: { "idempotency-key": input.ref },
      });
      if (typeof s.id !== "string" || typeof s.url !== "string") throw new GatewayError("Stripe did not return a setup page.");
      return { setupId: s.id, customerId: customer.id, checkout: { kind: "stripe", url: s.url } };
    },
    async confirmSetup(setupId) {
      const s = (await call(`/checkout/sessions/${encodeURIComponent(setupId)}?expand[]=setup_intent.payment_method`)) as {
        status?: string; customer?: string; setup_intent?: { status?: string; payment_method?: { id?: string; card?: { brand?: string; last4?: string } } };
      };
      if (s.status === "expired") return { failed: "The page to save the card expired." };
      const pm = s.setup_intent?.payment_method;
      if (s.status !== "complete" || s.setup_intent?.status !== "succeeded" || !pm?.id || !s.customer) return null;
      const brand = pm.card?.brand ? pm.card.brand[0]!.toUpperCase() + pm.card.brand.slice(1) : "Card";
      return { customerId: s.customer, methodId: pm.id, label: `${brand} •••• ${pm.card?.last4 ?? "????"}`, status: "active" };
    },
    /** An off-session PaymentIntent. Cards that need the customer (3-D Secure) fail here and are paid from Billing. */
    async charge(input) {
      const res = await cfg.fetch(`${cfg.apiUrl}/payment_intents`, {
        method: "POST",
        headers: { authorization: `Bearer ${cfg.secretKey}`, "content-type": "application/x-www-form-urlencoded", "idempotency-key": input.id },
        body: new URLSearchParams({
          amount: String(input.total * 100),
          currency: input.currency.toLowerCase(),
          customer: input.customerId,
          payment_method: input.methodId,
          off_session: "true",
          confirm: "true",
          description: input.item,
          "metadata[pebblo_order]": input.id,
          "metadata[pebblo_auto]": "1",
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; status?: string; error?: { code?: string; message?: string; payment_intent?: { id?: string } } };
      if (res.ok && body.id) {
        if (body.status === "succeeded") return { providerOrderId: body.id, paid: body.id };
        if (body.status === "processing") return { providerOrderId: body.id, pending: true };
        return { providerOrderId: body.id, failed: "Your bank asked you to approve this payment. Pay the renewal from Billing." };
      }
      if (res.status >= 500 || !body.error) throw new GatewayError(`Stripe did not take the payment: ${res.status}`);
      const reason = body.error.code === "authentication_required" ? "Your bank asked you to approve this payment. Pay the renewal from Billing." : (body.error.message ?? "The card was declined.");
      return { providerOrderId: body.error.payment_intent?.id ?? `pi_failed_${input.id}`, failed: reason };
    },
    async revoke(_customerId, methodId) {
      await call(`/payment_methods/${encodeURIComponent(methodId)}/detach`, { method: "POST", body: new URLSearchParams() }).catch((e) => {
        if (!(e instanceof GatewayError) || !/No such|not attached/i.test(e.message)) throw e;
      });
    },
    /** After the redirect back, ask Stripe whether the session was paid. */
    async verify(providerOrderId) {
      const s = await call(`/checkout/sessions/${encodeURIComponent(providerOrderId)}`);
      if (s.payment_status === "paid" || s.payment_status === "no_payment_required") return { paymentId: typeof s.payment_intent === "string" ? s.payment_intent : providerOrderId };
      if (s.status === "expired") return { failed: "The checkout page expired before payment." };
      return null;
    },
    webhook(raw, headers): GatewayEvent {
      const sig = header(headers, "stripe-signature") ?? "";
      const pairs = sig.split(",").map((p) => p.split("=") as [string, string | undefined]);
      const t = pairs.find(([k]) => k === "t")?.[1];
      const v1 = pairs.filter(([k, v]) => k === "v1" && v).map(([, v]) => v!);
      if (!cfg.webhookSecret || !t || !v1.length) throw new GatewayError("Bad Stripe webhook signature.");
      const expected = hmacHex(cfg.webhookSecret, `${t}.${raw.toString("utf8")}`);
      if (!v1.some((v) => sameHex(expected, v))) throw new GatewayError("Bad Stripe webhook signature.");
      if (Math.abs(Date.now() / 1000 - Number(t)) > 300) throw new GatewayError("Stripe webhook is too old.");
      const ev = JSON.parse(raw.toString("utf8")) as {
        type: string;
        data?: { object?: { id?: string; mode?: string; payment_status?: string; payment_intent?: string; metadata?: Record<string, string>; last_payment_error?: { message?: string } } };
      };
      const s = ev.data?.object;
      if (!s?.id) return { type: "ignored" };
      if (ev.type === "checkout.session.completed" && s.mode === "setup") return { type: "setup_done", setupId: s.id, proof: {} };
      // Automatic renewal charges (other PaymentIntents belong to Checkout sessions, handled above).
      if (ev.type.startsWith("payment_intent.") && s.metadata?.pebblo_auto === "1") {
        if (ev.type === "payment_intent.succeeded") return { type: "paid", providerOrderId: s.id, paymentId: s.id };
        if (ev.type === "payment_intent.payment_failed") return { type: "failed", providerOrderId: s.id, reason: s.last_payment_error?.message ?? "The card was declined." };
        return { type: "ignored" };
      }
      if ((ev.type === "checkout.session.completed" && s.payment_status === "paid") || ev.type === "checkout.session.async_payment_succeeded") {
        return { type: "paid", providerOrderId: s.id, paymentId: s.payment_intent ?? s.id };
      }
      if (ev.type === "checkout.session.async_payment_failed") return { type: "failed", providerOrderId: s.id, reason: "The payment failed." };
      if (ev.type === "checkout.session.expired") return { type: "expired", providerOrderId: s.id, reason: "The checkout page expired before payment." };
      return { type: "ignored" };
    },
  };
}
