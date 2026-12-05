import { ENTITLEMENTS, getPlan, isPaidPlanId, type AccountInfo, type Entitlements, type PlanId } from "./shared/plans.js";
import type { Subscription } from "../generated/prisma/client.js";
import { prisma } from "./db.js";
import { ACTIVE_STATUSES } from "./stripe.js";

export type Account = {
  plan: PlanId;
  role: "none" | "owner" | "member";
  entitlements: Entitlements;
  /** The subscription that grants (or last granted) the plan. */
  subscription: Subscription | null;
  /** TeamMember id when the plan comes from a seat on someone else's subscription. */
  seatId: string | null;
};

const isActive = (s: Subscription) => ACTIVE_STATUSES.includes(s.status);
const paidPlan = (s: Subscription) => (s.plan && isPaidPlanId(s.plan) ? s.plan : null);

/** The plan a user is entitled to right now, read from the database (kept in sync by webhooks). */
export async function getAccount(userId: string): Promise<Account> {
  const [owned, seat] = await Promise.all([
    prisma.subscription.findMany({ where: { ownerId: userId }, orderBy: { createdAt: "desc" } }),
    prisma.teamMember.findUnique({ where: { userId }, include: { subscription: true } }),
  ]);

  const activeOwned = owned.find((s) => isActive(s) && paidPlan(s));
  if (activeOwned) {
    const plan = paidPlan(activeOwned)!;
    return { plan, role: "owner", entitlements: ENTITLEMENTS[plan], subscription: activeOwned, seatId: null };
  }

  if (seat && isActive(seat.subscription)) {
    const plan = paidPlan(seat.subscription);
    // Team seats are a Business feature.
    if (plan && ENTITLEMENTS[plan].teamSeats > 1) {
      return { plan, role: "member", entitlements: ENTITLEMENTS[plan], subscription: seat.subscription, seatId: seat.id };
    }
  }

  // Starter. A past (lapsed) subscription still makes the user its owner for billing access.
  const lapsed = owned[0] ?? null;
  return {
    plan: "starter",
    role: lapsed ? "owner" : "none",
    entitlements: ENTITLEMENTS.starter,
    subscription: lapsed,
    seatId: null,
  };
}

// ---------- monthly usage ----------

export function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

export async function readUsage(userId: string) {
  const month = currentMonth();
  const row = await prisma.usage.findUnique({ where: { userId_month: { userId, month } } });
  return { month, used: row?.count ?? 0 };
}

export async function incrementUsage(userId: string): Promise<number> {
  const month = currentMonth();
  const row = await prisma.usage.upsert({
    where: { userId_month: { userId, month } },
    create: { userId, month, count: 1 },
    update: { count: { increment: 1 } },
  });
  return row.count;
}

export async function getAccountInfo(userId: string): Promise<AccountInfo> {
  const [account, usage] = await Promise.all([getAccount(userId), readUsage(userId)]);
  return {
    plan: account.plan,
    planName: getPlan(account.plan)?.name ?? "Starter",
    role: account.role,
    entitlements: account.entitlements,
    usage: { ...usage, limit: account.entitlements.monthlyInvoiceLimit },
  };
}
