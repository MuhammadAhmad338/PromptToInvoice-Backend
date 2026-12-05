import { createHmac, timingSafeEqual } from "node:crypto";
import { isPaidPlanId, type PaidPlanId } from "./shared/plans.js";
import { prisma } from "./db.js";

/**
 * Minimal Paddle Billing client (https://developer.paddle.com/api-reference).
 * The API key decides the environment: pdl_sdbx_apikey_... is sandbox, pdl_live_apikey_... is live.
 */

export class PaddleNotConfiguredError extends Error {
  constructor(what = "PADDLE_API_KEY") {
    super(`${what} is not set. Add it to .env.`);
  }
}

export class PaddleApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`Paddle ${status} ${code}: ${message}`);
  }
}

export const isSandbox = () => (process.env.PADDLE_API_KEY ?? "").includes("_sdbx_");

const apiBase = () => (isSandbox() ? "https://sandbox-api.paddle.com" : "https://api.paddle.com");

async function paddle<T>(method: string, path: string, body?: unknown): Promise<T> {
  const key = process.env.PADDLE_API_KEY;
  if (!key) throw new PaddleNotConfiguredError();
  const res = await fetch(apiBase() + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as {
    data?: T;
    error?: { code?: string; detail?: string };
  };
  if (!res.ok) {
    throw new PaddleApiError(res.status, json.error?.code ?? "unknown", json.error?.detail ?? res.statusText);
  }
  return json.data as T;
}

/** The fields of a Paddle subscription this app uses. */
export type PaddleSubscription = {
  id: string;
  status: string;
  customer_id: string;
  custom_data: Record<string, string> | null;
  items: { price: { id: string } }[];
  current_billing_period: { ends_at: string } | null;
  scheduled_change: { action: string; effective_at: string } | null;
};

export type PaddleTransaction = {
  id: string;
  status: string;
  customer_id: string | null;
  subscription_id: string | null;
  custom_data: Record<string, string> | null;
  checkout: { url: string | null } | null;
};

/** Statuses that keep paid features on. past_due gets a grace period while Paddle retries. */
export const ACTIVE_STATUSES = ["active", "trialing", "past_due"];

/** The Paddle price for a plan, from PADDLE_PRICE_PROFESSIONAL / PADDLE_PRICE_BUSINESS. */
export function priceId(planId: PaidPlanId): string {
  const name = planId === "professional" ? "PADDLE_PRICE_PROFESSIONAL" : "PADDLE_PRICE_BUSINESS";
  const id = process.env[name];
  if (!id) throw new PaddleNotConfiguredError(name);
  return id;
}

/** Which paid plan a subscription is on (ignores status). */
export function planFromPaddle(sub: PaddleSubscription): PaidPlanId | null {
  const price = sub.items[0]?.price.id;
  if (price && price === process.env.PADDLE_PRICE_PROFESSIONAL) return "professional";
  if (price && price === process.env.PADDLE_PRICE_BUSINESS) return "business";
  const meta = sub.custom_data?.plan ?? "";
  return isPaidPlanId(meta) ? meta : null;
}

/**
 * Copy a Paddle subscription into the database. The owner is found from custom_data.userId
 * (set on the checkout transaction, which Paddle copies to the subscription) or from the
 * customer id stored on the user. Returns false if no matching user exists.
 */
export async function syncSubscription(sub: PaddleSubscription): Promise<boolean> {
  const userId = sub.custom_data?.userId;
  const owner =
    (userId && (await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }))) ||
    (await prisma.user.findUnique({ where: { paddleCustomerId: sub.customer_id }, select: { id: true } }));
  if (!owner) return false;

  const endsAt = sub.scheduled_change?.effective_at ?? sub.current_billing_period?.ends_at;
  const data = {
    ownerId: owner.id,
    plan: planFromPaddle(sub),
    status: sub.status,
    cancelAtPeriodEnd: sub.scheduled_change?.action === "cancel",
    currentPeriodEnd: endsAt ? new Date(endsAt) : null,
  };
  await prisma.subscription.upsert({ where: { id: sub.id }, create: { id: sub.id, ...data }, update: data });
  return true;
}

export const getSubscription = (id: string) =>
  paddle<PaddleSubscription>("GET", `/subscriptions/${encodeURIComponent(id)}`);

export const getTransaction = (id: string) =>
  paddle<PaddleTransaction>("GET", `/transactions/${encodeURIComponent(id)}`);

/** Fetch a subscription from Paddle and store it. */
export async function refreshSubscription(id: string) {
  const sub = await getSubscription(id);
  await syncSubscription(sub);
  return sub;
}

/** The user's Paddle customer, created (or found by email) on first checkout. */
export async function ensureCustomer(user: { id: string; email: string; name: string }): Promise<string> {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { paddleCustomerId: true } });
  if (row.paddleCustomerId) return row.paddleCustomerId;

  let id: string;
  try {
    const customer = await paddle<{ id: string }>("POST", "/customers", {
      email: user.email,
      name: user.name,
      custom_data: { userId: user.id },
    });
    id = customer.id;
  } catch (error) {
    // A customer with this email already exists in Paddle (e.g. after a database reset).
    if (!(error instanceof PaddleApiError) || error.status !== 409) throw error;
    const found = await paddle<{ id: string }[]>("GET", `/customers?email=${encodeURIComponent(user.email)}`);
    if (!found[0]) throw error;
    id = found[0].id;
  }
  await prisma.user.update({ where: { id: user.id }, data: { paddleCustomerId: id } });
  return id;
}

/**
 * A draft transaction for a new subscription. Paddle returns a checkout URL on the
 * "Default payment link" set in the dashboard (our /pay page) with ?_ptxn=<transaction id>.
 */
export async function createCheckout(user: { id: string; email: string; name: string }, plan: PaidPlanId) {
  return paddle<PaddleTransaction>("POST", "/transactions", {
    items: [{ price_id: priceId(plan), quantity: 1 }],
    customer_id: await ensureCustomer(user),
    custom_data: { userId: user.id, plan },
    collection_mode: "automatic",
  });
}

/** Switch an existing subscription to another paid plan, charging or crediting the difference now. */
export async function changeSubscriptionPlan(sub: PaddleSubscription, plan: PaidPlanId) {
  return paddle<PaddleSubscription>("PATCH", `/subscriptions/${encodeURIComponent(sub.id)}`, {
    items: [{ price_id: priceId(plan), quantity: 1 }],
    proration_billing_mode: "prorated_immediately",
    custom_data: { ...sub.custom_data, plan },
  });
}

/** A customer portal link (payment method, invoices, cancel). */
export async function portalUrl(customerId: string, subscriptionIds: string[]): Promise<string> {
  const session = await paddle<{ urls: { general: { overview: string } } }>(
    "POST",
    `/customers/${encodeURIComponent(customerId)}/portal-sessions`,
    subscriptionIds.length ? { subscription_ids: subscriptionIds } : {},
  );
  return session.urls.general.overview;
}

/**
 * Verify a Paddle-Signature header ("ts=<unix>;h1=<hex hmac>"): HMAC-SHA256 of "<ts>:<raw body>"
 * with the notification destination's secret key.
 */
export function verifyWebhook(rawBody: Buffer, header: string, secret: string, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(
    header.split(";").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const ts = Number(parts.ts);
  if (!parts.ts || !Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${parts.ts}:`).update(rawBody).digest();
  // Paddle may send several h1 values while rotating secrets.
  return header
    .split(";")
    .filter((kv) => kv.trim().startsWith("h1="))
    .some((kv) => {
      const given = Buffer.from(kv.trim().slice(3), "hex");
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}
