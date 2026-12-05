import { Router } from "express";
import { ENTITLEMENTS } from "../shared/plans.js";
import { getAccount, getAccountInfo, readUsage } from "../account.js";
import { createInviteToken, readInviteToken, requireUser, requireUserOrLogin } from "../auth.js";
import { prisma } from "../db.js";
import { frontend } from "../env.js";
import { ACTIVE_STATUSES, getStripe, planFromStripe, refreshSubscription } from "../stripe.js";

export const accountRouter = Router();

/** Plan, entitlements and monthly usage, used by client components. */
accountRouter.get("/account", requireUser, async (req, res) => {
  res.set("Cache-Control", "private, no-store").json(await getAccountInfo(req.user!.id));
});

/** Everything the account page renders: plan, billing state, usage and team. */
accountRouter.get("/account/details", requireUser, async (req, res) => {
  const user = req.user!;
  const [account, usage] = await Promise.all([getAccount(user.id), readUsage(user.id)]);
  const sub = account.subscription;

  let team = null;
  if (account.role === "owner" && sub && account.entitlements.teamSeats > 1) {
    const members = await prisma.teamMember.findMany({
      where: { subscriptionId: sub.id },
      include: { user: { select: { name: true, email: true } } },
      orderBy: { createdAt: "asc" },
    });
    team = {
      total: account.entitlements.teamSeats,
      members: members.map((m) => ({ id: m.id, name: m.user.name, email: m.user.email })),
      inviteUrl: frontend(`/join?token=${encodeURIComponent(createInviteToken(sub.id))}`),
    };
  }

  res.set("Cache-Control", "private, no-store").json({
    user,
    plan: account.plan,
    role: account.role,
    entitlements: account.entitlements,
    seatId: account.seatId,
    usage: { ...usage, limit: account.entitlements.monthlyInvoiceLimit },
    subscription: sub && {
      id: sub.id,
      status: sub.status,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      currentPeriodEnd: sub.currentPeriodEnd,
    },
    team,
  });
});

// ---------- team seats ----------

/** Validates an invite link for the join page. */
accountRouter.get("/team/invite", async (req, res) => {
  const subId = readInviteToken(String(req.query.token ?? ""));
  const sub = subId
    ? await prisma.subscription.findUnique({ where: { id: subId }, include: { owner: { select: { name: true } } } })
    : null;
  res.set("Cache-Control", "private, no-store").json(
    sub ? { valid: true, ownerName: sub.owner.name } : { valid: false },
  );
});

/** A signed-in user accepts an invite link and takes one of the Business plan's seats. */
accountRouter.post(
  "/team/join",
  requireUserOrLogin((req) => `/join?token=${encodeURIComponent(String(req.body?.token ?? ""))}`),
  async (req, res) => {
    const token = String(req.body?.token ?? "");
    const fail = (reason: string) =>
      res.redirect(303, frontend(`/join?token=${encodeURIComponent(token)}&error=${reason}`));
    const userId = req.user!.id;

    const subId = readInviteToken(token);
    if (!subId) return fail("invalid");

    try {
      // Re-check with Stripe so a lapsed plan can't hand out seats.
      const stripeSub = await getStripe().subscriptions.retrieve(subId);
      await refreshSubscription(subId);
      const plan = planFromStripe(stripeSub);
      if (!ACTIVE_STATUSES.includes(stripeSub.status) || !plan || ENTITLEMENTS[plan].teamSeats <= 1) {
        return fail("inactive");
      }
      const sub = await prisma.subscription.findUnique({ where: { id: subId } });
      if (!sub) return fail("inactive");
      if (sub.ownerId === userId) return void res.redirect(303, frontend("/account?notice=own_team"));

      const existing = await prisma.teamMember.findUnique({ where: { userId } });
      if (existing?.subscriptionId === subId) {
        return void res.redirect(303, frontend("/account?notice=already_on_team"));
      }

      // The owner holds one of the plan's seats.
      const taken = await prisma.teamMember.count({ where: { subscriptionId: subId } });
      if (taken >= ENTITLEMENTS[plan].teamSeats - 1) return fail("full");

      // Joining a team replaces any seat the user held elsewhere.
      await prisma.teamMember.upsert({
        where: { userId },
        create: { userId, subscriptionId: subId },
        update: { subscriptionId: subId, createdAt: new Date() },
      });
      res.redirect(303, frontend("/account?notice=joined"));
    } catch (error) {
      console.error("Joining team failed:", error);
      fail("error");
    }
  },
);

/** The owner removes a teammate's seat, or a teammate leaves the team. */
accountRouter.post("/team/remove", requireUserOrLogin("/account"), async (req, res) => {
  const seatId = String(req.body?.seat ?? "");
  const seat = await prisma.teamMember.findUnique({ where: { id: seatId }, include: { subscription: true } });
  const userId = req.user!.id;
  const isOwner = seat?.subscription.ownerId === userId;
  const isSelf = seat?.userId === userId;
  if (!seat || !(isOwner || isSelf)) return void res.redirect(303, frontend("/account?notice=not_allowed"));

  await prisma.teamMember.delete({ where: { id: seat.id } });
  res.redirect(303, frontend(`/account?notice=${isSelf ? "left_team" : "seat_removed"}`));
});
