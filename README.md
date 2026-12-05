# PromptToInvoice API

Express 5 + Prisma 7 + PostgreSQL backend for [PromptToInvoice](https://github.com/MuhammadAhmad338/PromptToInvoice):
accounts (email/password and Google), business profiles, invoices, AI invoice generation,
monthly usage limits, Stripe subscriptions and team seats.

The frontend (Next.js) proxies every `/api/*` request to this server, so browsers only ever
talk to the frontend's domain and the session cookie is first-party there.

## Local setup

Requirements: Node 22.9+ and PostgreSQL (local, or a Neon database).

```bash
npm install            # also generates the Prisma client
cp .env.example .env   # fill in DATABASE_URL, JWT_SECRET, an AI key and Stripe keys
npm run db:migrate     # create the tables
npm run dev            # http://localhost:4000
```

Then run the frontend with `BACKEND_URL=http://localhost:4000` in its `.env.local`.

| Script | What it does |
| --- | --- |
| `npm run dev` | Start with auto-reload |
| `npm start` | Start (production) |
| `npm run typecheck` | Type-check |
| `npm run db:migrate` | Create and apply a migration after editing `prisma/schema.prisma` |
| `npm run db:deploy` | Apply pending migrations (production) |
| `npm run db:studio` | Browse the database |

## Layout

```
src/
  index.ts          app setup, middleware, error handler
  env.ts            configuration
  db.ts             Prisma client
  auth.ts           session cookie, requireUser, invite tokens
  account.ts        plan/entitlements per user, monthly usage
  stripe.ts         Stripe helpers and subscription sync
  shared/           plan limits and invoice schema (mirrored in the frontend's lib/)
  routes/
    auth.ts         signup, login, logout, me, Google OAuth
    account.ts      account details, team invites/seats
    billing.ts      checkout, billing portal, Stripe webhook
    data.ts         profiles, invoices, one-time browser-data import
    generate.ts     AI invoice generation
prisma/schema.prisma
```

`src/shared/plans.ts` and `src/shared/invoice.ts` mirror the frontend's `lib/plans.ts` and
`lib/invoice.ts`. When you change a plan's limits or an invoice field, change both.

## Configuration

See `.env.example`. Notes:

- **Database:** with Neon, use the pooled URL (`-pooler` host) for `DATABASE_URL` and the
  direct URL for `DIRECT_URL` (migrations). Use `sslmode=verify-full`.
- **Google sign-in:** OAuth client of type "Web application" with redirect URI
  `<FRONTEND_URL>/api/auth/google/callback`.
- **AI:** `AIML_*` (any OpenAI-compatible API, e.g. Google Gemini) takes precedence over
  `ANTHROPIC_API_KEY`.
- **Stripe webhook (local):** `stripe listen --forward-to localhost:4000/api/webhooks/stripe`,
  and put the printed `whsec_...` in `STRIPE_WEBHOOK_SECRET`.

## Deploy (Render)

**New → Blueprint** and pick this repo (uses `render.yaml`), or **New → Web Service** with:

- Build command: `npm ci && npx prisma migrate deploy`
- Start command: `npm start`
- Health check path: `/api/health`
- Environment: everything from `.env.example`, plus `NODE_ENV=production`, and
  `FRONTEND_URL` set to the frontend's public URL.

Stripe webhook endpoint in production: `https://<this-service>/api/webhooks/stripe` with events
`checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.payment_failed`.
