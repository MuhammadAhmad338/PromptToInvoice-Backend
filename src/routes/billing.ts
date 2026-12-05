import express, { Router } from "express";
import { getPlan, isPaidPlanId } from "../shared/plans.js";
import { getAccount } from "../account.js";
import { requireUser, requireUserOrLogin } from "../auth.js";
import { prisma } from "../db.js";
import { frontend } from "../env.js";
import {
  changeSubscriptionPlan,
  createCheckout,
  getSubscription,
  getTransaction,
  isSandbox,
  PaddleApiError,
  PaddleNotConfiguredError,
  portalUrl,
  refreshSubscription,
  syncSubscription,
  verifyWebhook,
  type PaddleSubscription,
  type PaddleTransaction,
} from "../paddle.js";

export const billingRouter = Router();

/** The same-site page a form was posted from, for returning there. */
function returnPath(referer: string | undefined): string {
  try {
    const url = new URL(referer ?? "");
    if (url.origin !== new URL(frontend("/")).origin) return "/account";
    // The landing page's plan buttons live in its pricing section.
    return url.pathname === "/" ? "/#pricing" : url.pathname + url.search;
  } catch {
    return "/account";
  }
}

function errorReason(error: unknown): string {
  if (error instanceof PaddleNotConfiguredError) return "not_configured";
  if (error instanceof PaddleApiError && (error.status === 401 || error.status === 403)) return "bad_key";
  if (error instanceof PaddleApiError && error.code === "transaction_default_checkout_url_not_set") {
    return "no_payment_link";
  }
  if (error instanceof PaddleApiError && error.code === "transaction_checkout_not_enabled") {
    return "checkout_not_enabled";
  }
  return "payment_error";
}

/** Settings the /pay page needs to start Paddle.js. The client-side token is public by design. */
billingRouter.get("/billing/config", (_req, res) => {
  res.json({
    clientToken: process.env.PADDLE_CLIENT_TOKEN ?? null,
    environment: isSandbox() ? "sandbox" : "production",
  });
});

/**
 * Starts a Paddle checkout for a plan, or switches an existing subscription.
 * Called by a plain <form method="post">: creates the transaction here (so the plan, customer
 * and user id can't be tampered with) and sends the browser to /pay, which opens Paddle's overlay.
 */
// Visitors from the pricing table are usually new, so send them to sign up first.
billingRouter.post("/checkout", requireUserOrLogin("/account", "/signup"), async (req, res) => {
  const plan = String(req.body?.plan ?? "");
  if (!isPaidPlanId(plan)) return void res.redirect(303, frontend("/checkout/canceled?error=invalid_plan"));
  const user = req.user!;

  try {
    const account = await getAccount(user.id);
    if (account.role === "member") return void res.redirect(303, frontend("/account?notice=member_cannot_change"));

    // Already subscribed: change the plan instead of starting a second subscription.
    if (account.role === "owner" && account.subscription && account.plan !== "starter") {
      if (account.plan === plan) return void res.redirect(303, frontend("/account?notice=already_on_plan"));
      const sub = await getSubscription(account.subscription.id).catch(async (error: unknown) => {
        if (!(error instanceof PaddleApiError) || error.status !== 404) throw error;
        // Not a Paddle subscription (e.g. left over from the Stripe era): retire it and start fresh.
        await prisma.subscription.update({ where: { id: account.subscription!.id }, data: { status: "canceled" } });
        return null;
      });
      if (sub) {
        await syncSubscription(await changeSubscriptionPlan(sub, plan));
        return void res.redirect(303, frontend("/account?notice=plan_changed"));
      }
    }

    const txn = await createCheckout(user, plan);
    // Always our own /pay page (not the dashboard's payment link), so local dev and previews work.
    const url = new URL(frontend("/pay"));
    url.searchParams.set("_ptxn", txn.id);
    // Closing the overlay returns to where the user started; no "canceled" page.
    url.searchParams.set("back", returnPath(req.get("referer")));
    res.redirect(303, url.toString());
  } catch (error) {
    console.error("Paddle checkout failed:", error);
    res.redirect(303, frontend(`/checkout/canceled?error=${errorReason(error)}`));
  }
});

/** Only the user a transaction was created for may look at it. */
async function ownTransaction(id: string, userId: string): Promise<PaddleTransaction | null> {
  if (!/^txn_[a-z0-9]+$/i.test(id)) return null;
  const txn = await getTransaction(id).catch(() => null);
  return txn && txn.custom_data?.userId === userId ? txn : null;
}

const PAID = ["paid", "completed"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * /pay sends the browser here when the overlay reports success. Store the subscription right
 * away (the webhook may lag). Paddle creates the subscription a moment after the payment.
 */
billingRouter.get("/checkout/complete", requireUserOrLogin("/account"), async (req, res) => {
  const id = String(req.query.txn ?? "");
  try {
    let txn = await ownTransaction(id, req.user!.id);
    for (let i = 0; txn && !txn.subscription_id && i < 5; i++) {
      await sleep(1000);
      txn = await getTransaction(id);
    }
    if (txn?.subscription_id) await refreshSubscription(txn.subscription_id);
  } catch (error) {
    console.error("Could not complete checkout:", error);
  }
  res.redirect(303, frontend(`/checkout/success?txn=${encodeURIComponent(id)}`));
});

/** Summary of a checkout for the success page; only for the user who paid. */
billingRouter.get("/checkout/session", requireUser, async (req, res) => {
  const txn = await ownTransaction(String(req.query.txn ?? ""), req.user!.id);
  if (!txn) return void res.status(404).json({ error: "Not found" });
  res.json({
    status: PAID.includes(txn.status) ? "complete" : txn.status,
    plan: getPlan(txn.custom_data?.plan ?? "")?.id ?? null,
    email: req.user!.email,
  });
});

/** Opens Paddle's customer portal (payment method, invoices, cancel) for the plan owner. */
billingRouter.post("/portal", requireUserOrLogin("/account"), async (req, res) => {
  try {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: req.user!.id },
      select: { paddleCustomerId: true, subscriptions: { select: { id: true } } },
    });
    if (!user.paddleCustomerId) return void res.redirect(303, frontend("/account?notice=no_billing"));
    res.redirect(303, await portalUrl(user.paddleCustomerId, user.subscriptions.map((s) => s.id)));
  } catch (error) {
    console.error("Paddle portal failed:", error);
    res.redirect(303, frontend("/checkout/canceled?error=portal"));
  }
});

/**
 * Paddle webhook (Developer tools → Notifications): keeps the subscriptions table in sync.
 * Mounted before express.json() because signature verification needs the raw body.
 */
export const webhookRouter = Router();

webhookRouter.post("/webhooks/paddle", express.raw({ type: "*/*" }), async (req, res) => {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("PADDLE_WEBHOOK_SECRET is not set");
    return void res.status(500).send("Webhook not configured");
  }
  const signature = req.header("paddle-signature");
  const body = req.body as Buffer;
  if (!signature || !Buffer.isBuffer(body) || !verifyWebhook(body, signature, secret)) {
    return void res.status(400).send("Invalid signature");
  }

  let event: { event_type: string; data: Record<string, unknown> };
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    return void res.status(400).send("Invalid JSON");
  }

  try {
    if (event.event_type.startsWith("subscription.")) {
      const sub = event.data as unknown as PaddleSubscription;
      if (!(await syncSubscription(sub))) console.warn(`[paddle] No user for subscription ${sub.id}`);
    } else if (event.event_type === "transaction.completed") {
      const txn = event.data as unknown as PaddleTransaction;
      if (txn.subscription_id) await refreshSubscription(txn.subscription_id);
    } else if (event.event_type === "transaction.payment_failed") {
      console.log(`[paddle] Payment failed for customer ${String(event.data.customer_id)}`);
    }
  } catch (error) {
    // A 5xx makes Paddle retry later.
    console.error(`[paddle] Handling ${event.event_type} failed:`, error);
    return void res.status(500).send("Error");
  }
  res.json({ received: true });
});
