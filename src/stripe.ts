import Stripe from "stripe";
import { getPlan, isPaidPlanId, PLANS, type PaidPlanId, type PlanId } from "../../lib/plans";
import { prisma } from "./db";

let _stripe: Stripe | null = null;

export class StripeNotConfiguredError extends Error {
  constructor() {
    super("STRIPE_SECRET_KEY is not set. Add it to backend/.env.");
  }
}

/** Lazily created so the server starts without keys present. */
export function getStripe(): Stripe {
  if (!process.env.STRIPE_SECRET_KEY) throw new StripeNotConfiguredError();
  _stripe ??= new Stripe(process.env.STRIPE_SECRET_KEY);
  return _stripe;
}

function envPriceId(planId: PaidPlanId): string | undefined {
  return (
    (planId === "professional"
      ? process.env.STRIPE_PRICE_PROFESSIONAL
      : process.env.STRIPE_PRICE_BUSINESS) || undefined
  );
}

/**
 * One stable Product per plan (id `pti_professional` / `pti_business`), created on first use,
 * so plan changes and the Customer Portal can tell which plan a subscription is on.
 */
async function ensurePlanProduct(planId: PaidPlanId): Promise<string> {
  const stripe = getStripe();
  const id = `pti_${planId}`;
  try {
    await stripe.products.retrieve(id);
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError) || error.statusCode !== 404) {
      throw error;
    }
    await stripe.products.create({
      id,
      name: `PromptToInvoice ${getPlan(planId)!.name}`,
      metadata: { pti_plan: planId },
    });
  }
  return id;
}

async function inlinePriceData(planId: PaidPlanId) {
  const plan = getPlan(planId)!;
  return {
    currency: "usd",
    unit_amount: plan.amount!,
    recurring: { interval: "month" as const },
    product: await ensurePlanProduct(planId),
  };
}

/** Line item for a plan's Checkout Session: a Dashboard price if configured, else inline. */
export async function planLineItem(
  planId: PaidPlanId,
): Promise<Stripe.Checkout.SessionCreateParams.LineItem> {
  const price = envPriceId(planId);
  if (price) return { price, quantity: 1 };
  return { quantity: 1, price_data: await inlinePriceData(planId) };
}

/** Switch an existing subscription to another paid plan, prorated. */
export async function changeSubscriptionPlan(subscriptionId: string, planId: PaidPlanId) {
  const stripe = getStripe();
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const item = sub.items.data[0];
  const price = envPriceId(planId);
  return stripe.subscriptions.update(subscriptionId, {
    items: [price ? { id: item.id, price } : { id: item.id, price_data: await inlinePriceData(planId) }],
    proration_behavior: "create_prorations",
    metadata: { ...sub.metadata, plan: planId },
  });
}

/** Statuses that keep paid features on. past_due gets a grace period while Stripe retries. */
export const ACTIVE_STATUSES = ["active", "trialing", "past_due"];

/** Which paid plan a Stripe subscription's price corresponds to (ignores status). */
export function planFromStripe(sub: Stripe.Subscription): PaidPlanId | null {
  const price = sub.items.data[0]?.price;
  if (price) {
    if (price.id === process.env.STRIPE_PRICE_PROFESSIONAL) return "professional";
    if (price.id === process.env.STRIPE_PRICE_BUSINESS) return "business";
    const productId = typeof price.product === "string" ? price.product : price.product.id;
    const fromProduct = productId.replace(/^pti_/, "");
    if (isPaidPlanId(fromProduct)) return fromProduct;
    // Legacy subscriptions created with throwaway inline products: match by amount.
    const byAmount = PLANS.find((p) => p.amount === price.unit_amount)?.id as PlanId | undefined;
    if (byAmount && isPaidPlanId(byAmount)) return byAmount;
  }
  const meta = sub.metadata?.plan ?? "";
  return isPaidPlanId(meta) ? meta : null;
}

const customerId = (c: string | Stripe.Customer | Stripe.DeletedCustomer) =>
  typeof c === "string" ? c : c.id;

/**
 * Copy a Stripe subscription into the database. The owner is found from the subscription's
 * metadata.userId (set at checkout) or from the customer id stored on the user.
 * Returns false if no matching user exists.
 */
export async function syncSubscription(sub: Stripe.Subscription): Promise<boolean> {
  const cus = customerId(sub.customer);
  const owner =
    (sub.metadata?.userId &&
      (await prisma.user.findUnique({ where: { id: sub.metadata.userId }, select: { id: true } }))) ||
    (await prisma.user.findUnique({ where: { stripeCustomerId: cus }, select: { id: true } }));
  if (!owner) return false;

  const periodEnd = sub.items.data[0]?.current_period_end;
  const data = {
    ownerId: owner.id,
    plan: planFromStripe(sub),
    status: sub.status,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    currentPeriodEnd: periodEnd ? new Date(periodEnd * 1000) : null,
  };
  await prisma.subscription.upsert({ where: { id: sub.id }, create: { id: sub.id, ...data }, update: data });
  return true;
}

/** Fetch a subscription from Stripe and store it. */
export async function refreshSubscription(subscriptionId: string) {
  return syncSubscription(await getStripe().subscriptions.retrieve(subscriptionId));
}

/** The user's Stripe customer, created on first checkout. */
export async function ensureCustomer(user: { id: string; email: string; name: string }): Promise<string> {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { stripeCustomerId: true } });
  if (row.stripeCustomerId) return row.stripeCustomerId;
  const customer = await getStripe().customers.create({
    email: user.email,
    name: user.name,
    metadata: { userId: user.id },
  });
  await prisma.user.update({ where: { id: user.id }, data: { stripeCustomerId: customer.id } });
  return customer.id;
}
