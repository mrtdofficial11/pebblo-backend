/**
 * Plans, prices and limits. Mirrors pebblo-frontend/src/config/plans.ts and the planLimits table
 * in pebblo-frontend/src/services/billing.service.ts. Change both together.
 * Prices are whole rupees / dollars, as the frontend shows them.
 */
export type PlanId = "free" | "starter" | "pro" | "agency";
export type Currency = "INR" | "USD";
export type BillingCycle = "monthly" | "annual";
export type Money = Record<Currency, number>;

export const PLAN_IDS = ["free", "starter", "pro", "agency"] as const satisfies readonly PlanId[];

export interface PlanLimits {
  credits: number;
  scans: number | "unlimited";
  aiFixes: number;
  projects: number;
  seats: number;
}

export const plans: Record<PlanId, { name: string; monthly: Money; limits: PlanLimits }> = {
  free: { name: "Free", monthly: { INR: 0, USD: 0 }, limits: { credits: 10, scans: 1, aiFixes: 0, projects: 1, seats: 1 } },
  starter: { name: "Starter", monthly: { INR: 499, USD: 7 }, limits: { credits: 50, scans: 3, aiFixes: 1, projects: 3, seats: 1 } },
  pro: { name: "Pro", monthly: { INR: 1499, USD: 19 }, limits: { credits: 200, scans: "unlimited", aiFixes: 5, projects: 10, seats: 3 } },
  agency: { name: "Agency", monthly: { INR: 4999, USD: 59 }, limits: { credits: 800, scans: "unlimited", aiFixes: 20, projects: 25, seats: 5 } },
};

/** Annual billing charges 10 months ("2 months free"). */
export const ANNUAL_MONTHS_CHARGED = 10;

export const extraAiFix: Money = { INR: 299, USD: 4 };

export const creditPacks = [
  { id: "pack-s", credits: 100, price: { INR: 899, USD: 10 } },
  { id: "pack-m", credits: 300, price: { INR: 2399, USD: 27 } },
  { id: "pack-l", credits: 1000, price: { INR: 6999, USD: 79 } },
] as const satisfies readonly { id: string; credits: number; price: Money }[];

export function planPrice(plan: PlanId, cycle: BillingCycle, currency: Currency): number {
  return plans[plan].monthly[currency] * (cycle === "annual" ? ANNUAL_MONTHS_CHARGED : 1);
}
