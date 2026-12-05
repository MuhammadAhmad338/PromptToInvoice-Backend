import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { Router, type Request, type Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { OAuth2Client } from "google-auth-library";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { prisma } from "../db.js";
import { env, frontend } from "../env.js";
import { clearSession, requireUser, safeNext, setSession } from "../auth.js";

export const authRouter = Router();

// Keyed on IP + email: behind a proxy many visitors can share an IP, so one person's failed
// attempts must not lock out everyone else.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip ?? "")}:${String(req.body?.email ?? "").trim().toLowerCase()}`,
  message: { error: "Too many attempts. Please wait a few minutes and try again." },
});

const oauthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, standardHeaders: "draft-8", legacyHeaders: false });

const publicUser = (u: { id: string; email: string; name: string; passwordHash?: string | null; googleId?: string | null }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  hasPassword: !!u.passwordHash,
  google: !!u.googleId,
});

const email = z.string().trim().toLowerCase().email("Enter a valid email address.").max(254);

const SignupSchema = z.object({
  name: z.string().trim().min(1, "Enter your name.").max(80),
  email,
  password: z.string().min(8, "Password must be at least 8 characters.").max(200),
});

const LoginSchema = z.object({ email, password: z.string().min(1).max(200) });

function firstIssue(error: z.ZodError) {
  return error.issues[0]?.message ?? "Invalid input.";
}

authRouter.post("/signup", limiter, async (req, res) => {
  const body = SignupSchema.safeParse(req.body);
  if (!body.success) return void res.status(400).json({ error: firstIssue(body.error) });

  const existing = await prisma.user.findUnique({ where: { email: body.data.email } });
  if (existing) {
    return void res.status(409).json({
      error: existing.passwordHash
        ? "An account with this email already exists. Sign in instead."
        : "This email is registered with Google. Use “Continue with Google”.",
    });
  }

  const user = await prisma.user.create({
    data: {
      name: body.data.name,
      email: body.data.email,
      passwordHash: await bcrypt.hash(body.data.password, 12),
    },
  });
  setSession(res, user.id);
  res.status(201).json({ user: publicUser(user) });
});

// A real hash to compare against when the email is unknown, so response time doesn't reveal it.
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString("hex"), 12);

authRouter.post("/login", limiter, async (req, res) => {
  const body = LoginSchema.safeParse(req.body);
  if (!body.success) return void res.status(400).json({ error: "Enter your email and password." });

  const user = await prisma.user.findUnique({ where: { email: body.data.email } });
  const ok = await bcrypt.compare(body.data.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !user.passwordHash || !ok) {
    return void res.status(401).json({
      error:
        user && !user.passwordHash
          ? "This account uses Google sign-in. Use “Continue with Google”."
          : "Incorrect email or password.",
    });
  }
  setSession(res, user.id);
  res.json({ user: publicUser(user) });
});

authRouter.post("/logout", (req, res) => {
  clearSession(res);
  // Plain <form> posts get a redirect; fetch() callers get JSON.
  if (req.accepts(["json", "html"]) === "html") {
    return void res.redirect(303, frontend("/login?notice=signed_out"));
  }
  res.json({ ok: true });
});

authRouter.get("/me", requireUser, async (req, res) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  res.set("Cache-Control", "private, no-store").json({ user: publicUser(user) });
});

// ---------- Google OAuth (authorization code flow) ----------

const OAUTH_COOKIE = "pti_oauth";
const redirectUri = () => frontend("/api/auth/google/callback");
const googleConfigured = () => !!(env.google.clientId && env.google.clientSecret);
const oauthClient = () => new OAuth2Client(env.google.clientId, env.google.clientSecret, redirectUri());

function loginError(res: Response, code: string) {
  res.redirect(303, frontend(`/login?error=${code}`));
}

authRouter.get("/google", (req: Request, res: Response) => {
  if (!googleConfigured()) return loginError(res, "google_not_configured");
  const state = randomBytes(16).toString("base64url");
  const next = safeNext(req.query.next);
  res.cookie(OAUTH_COOKIE, jwt.sign({ state, next }, env.jwtSecret, { expiresIn: "10m" }), {
    httpOnly: true,
    sameSite: "lax",
    secure: env.isProd,
    path: "/api/auth/google",
    maxAge: 10 * 60 * 1000,
  });
  const url = oauthClient().generateAuthUrl({
    scope: ["openid", "email", "profile"],
    state,
    prompt: "select_account",
  });
  res.redirect(303, url);
});

authRouter.get("/google/callback", oauthLimiter, async (req, res) => {
  const cookie = req.cookies?.[OAUTH_COOKIE];
  res.clearCookie(OAUTH_COOKIE, { path: "/api/auth/google" });

  let saved: { state: string; next: string };
  try {
    saved = jwt.verify(String(cookie ?? ""), env.jwtSecret) as typeof saved;
  } catch {
    return loginError(res, "google_expired");
  }
  if (req.query.error) return loginError(res, "google_cancelled");
  if (typeof req.query.code !== "string" || req.query.state !== saved.state) {
    return loginError(res, "google_failed");
  }

  try {
    const client = oauthClient();
    const { tokens } = await client.getToken(req.query.code);
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token!, audience: env.google.clientId });
    const p = ticket.getPayload();
    if (!p?.sub || !p.email || !p.email_verified) return loginError(res, "google_unverified");
    const emailAddr = p.email.toLowerCase();

    let user = await prisma.user.findUnique({ where: { googleId: p.sub } });
    if (!user) {
      const byEmail = await prisma.user.findUnique({ where: { email: emailAddr } });
      user = byEmail
        ? // Same verified email: link Google to the existing account.
          await prisma.user.update({ where: { id: byEmail.id }, data: { googleId: p.sub } })
        : await prisma.user.create({
            data: { email: emailAddr, name: p.name || emailAddr.split("@")[0], googleId: p.sub },
          });
    }
    setSession(res, user.id);
    res.redirect(303, frontend(saved.next));
  } catch (error) {
    console.error("Google sign-in failed:", error);
    loginError(res, "google_failed");
  }
});
