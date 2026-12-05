/*
 * Plans and what each one unlocks. The API enforces these limits.
 * The frontend (PromptToInvoice repo, lib/plans.ts) has the same definitions for display:
 * when you change a plan's price or limits, change both.
 */

export type PlanId = "starter" | "professional" | "business" | "enterprise";

export type Plan = {
  id: PlanId;
  name: string;
  who: string;
  /** Monthly price in USD cents; null = free or custom */
  amount: number | null;
  priceLabel: string;
  featured?: boolean;
  features: string[];
};

export const PLANS: Plan[] = [
  {
    id: "starter",
    name: "Starter",
    who: "Freelancers & solo founders",
    amount: null,
    priceLabel: "Free",
    features: ["5 AI-generated invoices/month", "1 business profile", "USD / EUR", "Invoice history"],
  },
  {
    id: "professional",
    name: "Professional",
    who: "Growing small businesses",
    amount: 1500,
    priceLabel: "$15",
    featured: true,
    features: ["Unlimited AI invoices", "Branded templates & logo", "Dashboard analytics", "Everything in Starter"],
  },
  {
    id: "business",
    name: "Business",
    who: "Agencies & multi-client teams",
    amount: 3900,
    priceLabel: "$39",
    features: [
      "Up to 10 business profiles",
      "5 team seats",
      "Priority support",
      "Advanced reporting & CSV export",
      "Everything in Professional",
    ],
  },
  {
    id: "enterprise",
    name: "Enterprise",
    who: "High-volume organizations",
    amount: null,
    priceLabel: "Custom",
    features: ["API access", "Custom integrations", "SLA", "Dedicated onboarding"],
  },
];

/** Plans that are sold through Stripe Checkout */
export const PAID_PLAN_IDS = ["professional", "business"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

export function getPlan(id: string): Plan | undefined {
  return PLANS.find((p) => p.id === id);
}

/** What each plan unlocks. The single source of truth for feature gating. */
export type Entitlements = {
  /** AI generations per calendar month; null = unlimited */
  monthlyInvoiceLimit: number | null;
  maxProfiles: number;
  brandedTemplates: boolean;
  analytics: boolean;
  advancedReporting: boolean;
  /** Total seats including the owner; 1 = no team */
  teamSeats: number;
  prioritySupport: boolean;
};

export const ENTITLEMENTS: Record<PlanId, Entitlements> = {
  starter: {
    monthlyInvoiceLimit: 5,
    maxProfiles: 1,
    brandedTemplates: false,
    analytics: false,
    advancedReporting: false,
    teamSeats: 1,
    prioritySupport: false,
  },
  professional: {
    monthlyInvoiceLimit: null,
    maxProfiles: 1,
    brandedTemplates: true,
    analytics: true,
    advancedReporting: false,
    teamSeats: 1,
    prioritySupport: false,
  },
  business: {
    monthlyInvoiceLimit: null,
    maxProfiles: 10,
    brandedTemplates: true,
    analytics: true,
    advancedReporting: true,
    teamSeats: 5,
    prioritySupport: true,
  },
  enterprise: {
    monthlyInvoiceLimit: null,
    maxProfiles: 50,
    brandedTemplates: true,
    analytics: true,
    advancedReporting: true,
    teamSeats: 50,
    prioritySupport: true,
  },
};

export function isPaidPlanId(id: string): id is PaidPlanId {
  return (PAID_PLAN_IDS as readonly string[]).includes(id);
}

/** Shape returned by GET /api/account and used by client components. */
export type AccountInfo = {
  plan: PlanId;
  planName: string;
  role: "none" | "owner" | "member";
  entitlements: Entitlements;
  usage: { used: number; limit: number | null; month: string };
};
