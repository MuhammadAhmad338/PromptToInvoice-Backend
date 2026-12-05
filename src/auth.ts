import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "./db.js";
import { env, frontend } from "./env.js";

/*
 * Sessions are a signed JWT in an httpOnly cookie. The browser only ever talks to the
 * Next.js origin (which proxies /api/* here), so the cookie is first-party there.
 */

export const SESSION_COOKIE = "pti_session";
const SESSION_DAYS = 30;

type SessionToken = { uid: string; typ: "session" };

export function setSession(res: Response, userId: string) {
  const token = jwt.sign({ uid: userId, typ: "session" } satisfies SessionToken, env.jwtSecret, {
    expiresIn: `${SESSION_DAYS}d`,
  });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.isProd,
    path: "/",
    maxAge: SESSION_DAYS * 86_400_000,
  });
}

export function clearSession(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

function readSession(req: Request): string | null {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== "string") return null;
  try {
    const data = jwt.verify(token, env.jwtSecret) as SessionToken;
    return data.typ === "session" ? data.uid : null;
  } catch {
    return null;
  }
}

export type AuthedUser = { id: string; email: string; name: string };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthedUser;
    }
  }
}

/** Attaches req.user when a valid session cookie is present. Never rejects. */
export async function loadUser(req: Request, res: Response, next: NextFunction) {
  const uid = readSession(req);
  const user = uid
    ? await prisma.user.findUnique({ where: { id: uid }, select: { id: true, email: true, name: true } })
    : null;
  if (user) req.user = user;
  // Drop an expired or orphaned cookie so the frontend stops treating the visitor as signed in.
  else if (req.cookies?.[SESSION_COOKIE]) clearSession(res);
  next();
}

/** For JSON endpoints: 401 without a session. */
export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: "Please sign in to continue.", code: "unauthenticated" });
    return;
  }
  next();
}

/** For HTML form posts: send the browser to the login page, then back to `returnTo`. */
export function requireUserOrLogin(
  returnTo: string | ((req: Request) => string),
  page: "/login" | "/signup" = "/login",
) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.user) return next();
    const back = typeof returnTo === "function" ? returnTo(req) : returnTo;
    res.redirect(303, frontend(`${page}?next=${encodeURIComponent(back)}`));
  };
}

/** Only allow same-site relative paths as post-login destinations. */
export function safeNext(value: unknown, fallback = "/dashboard"): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : fallback;
}

// ---------- team invite links ----------

type InviteToken = { sub: string; typ: "invite" };

export function createInviteToken(subscriptionId: string): string {
  return jwt.sign({ sub: subscriptionId, typ: "invite" } satisfies InviteToken, env.jwtSecret, {
    expiresIn: "7d",
  });
}

export function readInviteToken(token: string): string | null {
  try {
    const data = jwt.verify(token, env.jwtSecret) as InviteToken;
    return data.typ === "invite" ? data.sub : null;
  } catch {
    return null;
  }
}
