// Loaded first: it normalizes environment variables before any other module reads them.
import "./env.js";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { loadUser } from "./auth.js";
import { prisma } from "./db.js";
import { env } from "./env.js";
import { accountRouter } from "./routes/account.js";
import { authRouter } from "./routes/auth.js";
import { billingRouter, webhookRouter } from "./routes/billing.js";
import { dataRouter } from "./routes/data.js";
import { generateRouter } from "./routes/generate.js";

const app = express();

// Requests arrive through the Next.js proxy (and a load balancer in production).
// Number of proxy hops to trust for the client IP; see README → Deploy.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));
app.disable("x-powered-by");
// Security headers for a JSON/redirect-only API.
app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  });
  if (env.isProd) res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});
// Browsers normally go through the frontend's /api proxy; CORS covers calling the API directly.
app.use(cors({ origin: env.frontendUrl, credentials: true }));

// Paddle signatures cover the raw body, so the webhook is registered before the JSON parser.
app.use("/api", webhookRouter);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(cookieParser());
app.use(loadUser);

app.get("/api/health", async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ ok: true });
});

app.use("/api/auth", authRouter);
app.use("/api", accountRouter);
app.use("/api", billingRouter);
app.use("/api", dataRouter);
app.use("/api", generateRouter);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Express recognizes error handlers by their four parameters.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error);
  if (res.headersSent) return;
  const status = (error as { status?: number })?.status;
  // body-parser errors (malformed JSON, too large) carry a 4xx status.
  if (status && status >= 400 && status < 500) {
    return void res.status(status).json({ error: "Invalid request." });
  }
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

// On Vercel the platform serves the exported app; elsewhere (local, Render, Docker) we listen.
if (!process.env.VERCEL) {
  app.listen(env.port, () => {
    console.log(`PromptToInvoice API listening on http://localhost:${env.port}`);
  });
}

export default app;
