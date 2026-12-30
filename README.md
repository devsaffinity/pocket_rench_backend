# Pocket Wrench: Backend API

Node.js 22 · Express 5 · TypeScript · MongoDB (Mongoose) · Socket.IO · BullMQ/Redis · Stripe + Stripe Connect · S3/CloudFront · FCM

The REST API, realtime chat and background jobs for the Pocket Wrench customer and mechanic apps.

## Quick start (local)

```bash
cp .env.example .env          # defaults work locally: mock payments, local file storage, console email/SMS/push
docker compose up -d          # MongoDB + Redis (Redis is optional locally)
npm install
npm run seed -- --demo        # catalog (cities, specialties, brands…) + demo accounts
npm run dev                   # http://localhost:4000  ·  API docs: http://localhost:4000/docs
```

Demo accounts (password `Password123`): `customer@demo.pocketwrench.app`, `mechanic@demo.pocketwrench.app` (verified, Dallas), `mechanic2@demo.pocketwrench.app` (verified, LA).

OTP codes, emails and push notifications are printed to the console while the `*_DRIVER=console` settings are on.

| Script | |
|---|---|
| `npm run dev` | API + in-process worker with hot reload |
| `npm test` | Integration tests (in-memory MongoDB, or set `TEST_MONGODB_URI=mongodb://127.0.0.1:27017` to use the Docker one) |
| `npm run typecheck` / `npm run build` | |
| `npm run seed [-- --demo]` | Upsert master data (safe to re-run) |
| `npm start` / `npm run start:worker` | Production API / worker (after build) |

## API conventions

- Base URL `/api/v1`. Interactive docs at `/docs`, raw spec at `/openapi.json` (generated from the route definitions, so they never drift).
- Auth: `Authorization: Bearer <accessToken>`. Access tokens last 15 min; refresh with `POST /auth/refresh` (refresh tokens are **single-use**: always store the new one).
- Success: `{ "success": true, "data": … }`. Error: `{ "success": false, "error": { "code", "message", "details?" } }`. The app should branch on `code`.
- **Money is integer cents (USD)** everywhere (`priceCents: 10000` = $100.00).
- Lists: `?page=1&limit=20` → `{ items, page, limit, total, hasMore }`. Chat messages use `?before=<messageId>`.
- File uploads: `POST /media/upload-url` → `PUT` bytes to `uploadUrl` → `POST /media/:id/complete` → use the `mediaId`.
- Realtime: see [docs/SOCKETS.md](docs/SOCKETS.md).

## How the money flows

```
Customer pays $84 (100 − 20% offer + 5% fee) ─► held by the platform (Stripe)
Mechanic accepts within the reply window   ─► else expired → automatic full refund
Customer marks resolved (or auto after 7d) ─► mechanic earning $68 (−15%) "pending"
+3 days                                    ─► transferred to mechanic's Stripe Connect balance
Stripe pays out on the mechanic's schedule  (weekly, Monday by default)
Refund request open                        ─► earning "on hold" until decided
```

Fees, release days, auto-resolve days and the refund window come from env defaults and can be overridden per platform in the `settings` collection (the admin panel will edit them).

## Booking lifecycle

`pending_payment → awaiting_mechanic → active → resolved`, or `declined` / `expired` / `cancelled` (all refunded in full automatically).
Time-based transitions (expiry, auto-resolve, payout release) run in the worker's minute sweeper (`src/jobs/sweeper.ts`). Each transition is an atomic status update, so running several workers is safe.

## Project layout

```
src/
  app.ts, server.ts, worker.ts     HTTP app, API process, standalone worker process
  config/                          env (validated), logger, Mongo, Redis
  core/                            route registry (zod validation + auth + OpenAPI), shared types
  middlewares/                     auth, errors, rate limits, body sanitising
  services/                        storage (S3/local), email (SES), SMS (SNS), push (FCM)
  jobs/                            queue, worker, sweeper
  realtime/                        Socket.IO server + emitter
  modules/
    auth  users  catalog  media  mechanics  requests  bookings  chat
    payments  payouts  refunds  reviews  notifications  system(config, feedback, dev tools)
scripts/seed.ts                    master data + demo accounts
tests/                             end-to-end API tests
```

## Development helpers (`/api/v1/dev`, never mounted in production)

| Endpoint | Purpose |
|---|---|
| `POST /dev/payments/:bookingId/succeed` · `/fail` | Simulate the payment result in mock mode |
| `POST /dev/mechanics/:userId/verification` | Approve/reject a mechanic (stand-in for the admin panel) |
| `POST /dev/refunds/:caseId/decision` | Approve/reject a refund request (admin stand-in) |
| `POST /dev/time-travel` | Make a booking's deadlines due now and run the sweeper |
| `POST /dev/sweep` | Run scheduled jobs now |

## Admin panel API (`/api/admin`)

The admin panel (separate repo, `pocket-wrench-admin`) talks to `/api/admin`. It follows the panel's own contract,
not the mobile one:

- **Cookie sessions.** `POST /api/admin/auth/login` sets an httpOnly `pw_admin_session` cookie (path `/api/admin`).
  Serve the panel and API from the same site: in development Vite proxies `/api` to this server; in production put
  a rewrite in front of the panel (for example a Vercel rewrite of `/api/:path*` to `https://<api-host>/api/:path*`).
- **Plain JSON responses** (no `{ success, data }` wrapper). Lists return `{ data, meta: { page, pageSize, total } }`;
  errors are `{ error: { code, message, details } }`.
- **Roles and permissions.** Six built-in roles (Super Admin, Verifier, Moderator, Support, Finance, Analyst) are
  created on first use; custom roles can be added in the panel. Every change is written to the audit log.
- **Two-factor sign-in** with any authenticator app, set up from the panel's Profile page, plus single-use backup codes.

Create the first admin:

```bash
npm run admin:create -- --email you@company.com --name "Your Name"                       # emails an invite link
npm run admin:create -- --email you@company.com --name "Your Name" --password "Secret12345"  # local dev only
```

New app endpoints that feed the admin: `POST /api/v1/reports` (report a user, mechanic, request, message or review)
and `/api/v1/support/tickets` (Help & Support conversations).

## Not built yet (on purpose)

| Item | Status |
|---|---|
| On-Site Visit, $75 minimum fee | Waiting on client answers. On-site tiers can be configured but aren't bookable (`features.onSiteVisit`). |
| Bundle offers | Waiting on client answers. The API returns `FEATURE_NOT_AVAILABLE`. |
| Live video / calls / live stream | Phase 2. Video tiers aren't bookable yet (`features.videoConsultation`). |
| Premium mechanic plans | Later phase (`isPremium` flag exists on the profile). |
| PayPal payouts | Later. Bank account + debit card are handled by Stripe Connect. |

Deployment: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
