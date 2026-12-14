import type { Gateway } from "./types.ts";

/**
 * Development only: no money moves. The UPI id "fail@upi" declines, to show the failure state.
 * Saved methods: "fail@upi" is refused at setup; "decline@upi" saves, but every renewal charge on it fails.
 */
export const mockGateway: Gateway = {
  name: "mock",
  async create(order) {
    return { providerOrderId: `mock_${order.id}`, checkout: { kind: "mock" } };
  },
  async verify(providerOrderId, proof) {
    if (proof.upiId === "fail@upi") return { failed: "The payment was declined by the bank. No money was taken." };
    return { paymentId: `mockpay_${providerOrderId.slice(5)}` };
  },
  async setup(input) {
    return { setupId: `mockset_${input.ref}`, customerId: `mockcus_${input.ref}`, checkout: { kind: "mock" } };
  },
  async confirmSetup(setupId, proof) {
    const upi = proof.upiId?.trim();
    if (upi === "fail@upi") return { failed: "The bank did not approve the mandate." };
    const decline = upi === "decline@upi";
    return {
      customerId: `mockcus_${setupId.slice(8)}`,
      methodId: `mockpm_${decline ? "decline_" : ""}${setupId.slice(8)}`,
      label: upi ? `UPI AutoPay (${upi})` : "Test card •••• 4242",
      status: "active",
    };
  },
  async charge(input) {
    const providerOrderId = `mock_${input.id}`;
    if (input.methodId.startsWith("mockpm_decline_")) return { providerOrderId, failed: "The bank declined the automatic payment." };
    return { providerOrderId, paid: `mockpay_${input.id}` };
  },
  async revoke() {},
};
