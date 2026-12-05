import express, { Router } from "express";
import Stripe from "stripe";
import { getPlan, isPaidPlanId } from "../shared/plans.js";
import { getAccount } from "../account.js";
import { requireUser, requireUserOrLogin } from "../auth.js";
import { prisma } from "../db.js";
import { frontend } from "../env.js";
import {
  changeSubscriptionPlan,
  ensureCustomer,
  getStripe,
  planLineItem,
  refreshSubscription,
  StripeNotConfiguredError,
  syncSubscription,
} from "../stripe.js";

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

/**
 * Starts a Stripe Checkout subscription for a plan, or switches an existing subscription.
 * Called by a plain <form method="post">, so it works without JS.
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
      await changeSubscriptionPlan(account.subscription.id, plan);
      await refreshSubscription(account.subscription.id);
      return void res.redirect(303, frontend("/account?notice=plan_changed"));
    }

    const session = await getStripe().checkout.sessions.create({
      mode: "subscription",
      customer: await ensureCustomer(user),
      client_reference_id: user.id,
      line_items: [await planLineItem(plan)],
      success_url: frontend("/api/checkout/complete?session_id={CHECKOUT_SESSION_ID}"),
      // Backing out of Checkout just returns to where the user started; no "canceled" page.
      cancel_url: frontend(returnPath(req.get("referer"))),
      allow_promotion_codes: true,
      billing_address_collection: "auto",
      metadata: { plan, userId: user.id },
      subscription_data: { metadata: { plan, userId: user.id } },
    });
    if (!session.url) throw new Error("Checkout Session has no URL");
    res.redirect(303, session.url);
  } catch (error) {
    let reason = "stripe_error";
    if (error instanceof StripeNotConfiguredError) reason = "not_configured";
    else if (error instanceof Stripe.errors.StripeAuthenticationError) reason = "bad_key";
    console.error("Stripe checkout failed:", error);
    res.redirect(303, frontend(`/checkout/canceled?error=${reason}`));
  }
});

/** Stripe redirects here after Checkout; store the subscription right away (the webhook may lag). */
billingRouter.get("/checkout/complete", async (req, res) => {
  const sessionId = String(req.query.session_id ?? "");
  try {
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (session.status === "complete" && subId) await refreshSubscription(subId);
  } catch (error) {
    console.error("Could not complete checkout:", error);
  }
  res.redirect(303, frontend(`/checkout/success?session_id=${encodeURIComponent(sessionId)}`));
});

/** Summary of a Checkout Session for the success page; only for the user who paid. */
billingRouter.get("/checkout/session", requireUser, async (req, res) => {
  try {
    const session = await getStripe().checkout.sessions.retrieve(String(req.query.session_id ?? ""));
    if (session.client_reference_id !== req.user!.id) return void res.status(404).json({ error: "Not found" });
    res.json({
      status: session.status,
      plan: getPlan(session.metadata?.plan ?? "")?.id ?? null,
      email: session.customer_details?.email ?? null,
    });
  } catch {
    res.status(404).json({ error: "Not found" });
  }
});

/** Opens the Stripe Customer Portal (update card, invoices, cancel) for the plan owner. */
billingRouter.post("/portal", requireUserOrLogin("/account"), async (req, res) => {
  try {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!user.stripeCustomerId) return void res.redirect(303, frontend("/account?notice=no_billing"));
    const portal = await getStripe().billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: frontend("/account"),
    });
    res.redirect(303, portal.url);
  } catch (error) {
    console.error("Stripe portal failed:", error);
    res.redirect(303, frontend("/checkout/canceled?error=portal"));
  }
});

/**
 * Stripe webhook: keeps the subscriptions table in sync. Mounted before express.json()
 * because signature verification needs the raw body.
 *
 * Local testing: stripe listen --forward-to localhost:4000/api/webhooks/stripe
 */
export const webhookRouter = Router();

webhookRouter.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("STRIPE_WEBHOOK_SECRET is not set");
    return void res.status(500).send("Webhook not configured");
  }
  const signature = req.header("stripe-signature");
  if (!signature) return void res.status(400).send("Missing signature");

  let event: Stripe.Event;
  try {
    event = await getStripe().webhooks.constructEventAsync(req.body as Buffer, signature, secret);
  } catch (error) {
    console.error("Webhook signature verification failed:", error);
    return void res.status(400).send("Invalid signature");
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const subId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      if (subId) await refreshSubscription(subId);
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      if (!(await syncSubscription(sub))) console.warn(`[stripe] No user for subscription ${sub.id}`);
      break;
    }
    case "invoice.payment_failed":
      console.log(`[stripe] Payment failed for customer ${event.data.object.customer}`);
      break;
  }
  res.json({ received: true });
});
