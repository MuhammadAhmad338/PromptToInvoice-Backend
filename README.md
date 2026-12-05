# PromptToInvoice API

Express 5 + Prisma 7 + PostgreSQL backend for [PromptToInvoice](https://github.com/MuhammadAhmad338/PromptToInvoice):
accounts (email/password and Google), business profiles, invoices, AI invoice generation,
monthly usage limits, Paddle subscriptions and team seats.

The frontend (Next.js) proxies every `/api/*` request to this server, so browsers only ever
talk to the frontend's domain and the session cookie is first-party there.

## Local setup

Requirements: Node 22.9+ and PostgreSQL (local, or a Neon database).

```bash
npm install            # also generates the Prisma client
cp .env.example .env   # fill in DATABASE_URL, JWT_SECRET, an AI key and Paddle keys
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
  paddle.ts         Paddle API client, webhook signatures, subscription sync
  shared/           plan limits and invoice schema (mirrored in the frontend's lib/)
  routes/
    auth.ts         signup, login, logout, me, Google OAuth
    account.ts      account details, team invites/seats
    billing.ts      checkout, billing portal, Paddle webhook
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
- **Paddle:** see [Billing (Paddle)](#billing-paddle).

## Deploy (Vercel)

Vercel runs the Express app as a function with no config: `src/index.ts` exports the app,
and `npm run vercel-build` generates the Prisma client and applies pending migrations on every
deploy. `vercel.json` pins the function to `cle1` (Cleveland), next to a Neon `us-east-2` database.

1. <https://vercel.com> → **Add New → Project** → import this repo (Framework Preset: Express).
2. Add the environment variables from `.env.example` (Vercel sets `NODE_ENV` itself).
   Set `FRONTEND_URL` to the frontend's public URL.
3. Deploy, then check `https://<this-project>.vercel.app/api/health` returns `{"ok":true}`.

Imports use explicit `.js` extensions because Vercel runs the compiled files as plain Node ESM.
Prefer named imports for packages that ship both CommonJS and ESM builds.

It also runs anywhere Node 22.9+ runs (Render with `render.yaml`, Railway, Docker):
`npm ci && npm run db:deploy`, then `npm start`.

## Billing (Paddle)

Paddle is the merchant of record: it charges customers, handles sales tax/VAT and pays out
(wire or Payoneer). Start in the sandbox (<https://sandbox-login.paddle.com/signup>, separate
from the live account); switching to live is only a change of keys and price ids.

1. **Catalog → Products:** create "PromptToInvoice Professional" with a monthly price of
   $15 and "PromptToInvoice Business" with $39/month. Copy the price ids (`pri_...`) into
   `PADDLE_PRICE_PROFESSIONAL` and `PADDLE_PRICE_BUSINESS`.
2. **Developer tools → Authentication:** create an API key (`PADDLE_API_KEY`) and a
   client-side token (`PADDLE_CLIENT_TOKEN`).
3. **Checkout → Checkout settings → Default payment link:** `<FRONTEND_URL>/pay`.
   (Live accounts need the domain approved first; Paddle checks for pricing, terms, privacy
   and refund pages.)
4. **Developer tools → Notifications → New destination:** URL
   `<FRONTEND_URL>/api/webhooks/paddle` (or this API's own URL), events
   `subscription.created`, `subscription.updated`, `subscription.canceled`,
   `subscription.past_due`, `subscription.paused`, `subscription.resumed`,
   `subscription.activated`, `transaction.completed`. Put its secret key (`pdl_ntfset_...`)
   in `PADDLE_WEBHOOK_SECRET`.

How it flows: the plan buttons post to `/api/checkout`, which creates a Paddle transaction
(price, customer and user id set server-side) and redirects to the frontend's `/pay?_ptxn=...`.
That page opens Paddle's checkout overlay; on success it calls `/api/checkout/complete`,
which stores the subscription. Webhooks keep it in sync after that (renewals, cancellations,
failed payments). Sandbox test card: `4242 4242 4242 4242`, any future date, any CVC.
