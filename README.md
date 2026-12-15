# Pebblo backend

The API behind the Pebblo web app ([pebblo-frontend](https://github.com/mrtdofficial11/pebblo-frontend)). Everything for the
backend lives in this repository, along with the production stack in [`deploy`](deploy/README.md).

**Stack:** Node 22+, TypeScript, Fastify 5, PostgreSQL with Drizzle ORM, Zod validation, Vitest.
Locally it uses an embedded Postgres (PGlite), so there is nothing to install besides Node.

## Quick start

```bash
cd backend
npm install
cp .env.example .env     # optional: the defaults work for local development
npm run dev              # http://localhost:4000, reloads on save
```

`npm run dev` creates the database in `.data/pglite` and applies migrations on start.
Emails (sign-up codes, reset links, invites) are printed to the terminal instead of being sent.

The builder's AI calls Claude. Give the server credentials with `ant auth login`, or put
`ANTHROPIC_API_KEY=...` in `.env`. Without them, AI replies say "The AI is not set up on this server yet"
and charge nothing. To work offline, set `AI_PROVIDER=mock` in `.env` for canned replies.

Check it is up: `GET http://localhost:4000/health/ready` returns `{"status":"ok","database":"ok"}`.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Start with reload (tsx watch) |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm test` | API tests on a fresh in-memory database per file |
| `npm run typecheck` | TypeScript, no output |
| `npm run db:generate` | Write a new SQL migration to `drizzle/` after changing `src/db/schema` |
| `npm run db:migrate` | Apply migrations to `DATABASE_URL` (run before each production deploy; in the Docker image: `node dist/db/migrate-cli.js`) |

## Folder layout

```
pebblo-backend/
  src/
    server.ts            entry: env, database, listen, graceful shutdown
    app.ts               buildApp(): plugins, security, routes (used by tests too)
    config/              env.ts (checked env vars), plans.ts (prices and limits)
    db/
      client.ts          opens Postgres (DATABASE_URL) or embedded PGlite
      schema/            tables: users, workspaces, billing, projects
      migrate-cli.ts     npm run db:migrate
    lib/                 errors, ids and tokens, password hashing, mailer, device names
    plugins/             auth (sessions, roles), errors, origin check, request context types
    modules/<area>/      routes.ts (HTTP + Zod), service.ts (logic and queries), schemas/dto
      health/ auth/ account/ workspaces/ projects/ billing/ builder/ scans/ fixes/
    modules/builder/ai/  the AI layer: types, prompts and tool schemas (builder replies and fixes), Claude provider, mock provider
    modules/scans/engine/ Launch Check rules (security and readiness), scoring
  drizzle/               generated SQL migrations (commit these)
  test/                  API tests (Vitest + fastify.inject)
```

Rule of thumb: routes validate and authorise, services do the work, nothing else touches the database.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` requires `DATABASE_URL` and refuses mock payments |
| `PORT`, `HOST` | `4000`, `0.0.0.0` | Where the server listens |
| `DATABASE_URL` | empty | Postgres URL. Empty uses the embedded database in `.data/pglite`. In production a database on another machine (e.g. Supabase) needs `?sslmode=verify-full&sslrootcert=<CA file>`; see `deploy/README.md` |
| `APP_ORIGIN` | `http://localhost:5173` | Frontend origin(s), comma-separated. Used for CORS, the CSRF origin check and email links |
| `SESSION_DAYS` | `30` | How long a sign-in lasts |
| `MAIL_DRIVER` | `console` | `console` logs emails. `resend` (Resend's API) or `smtp` (any SMTP server). Production refuses `console` |
| `MAIL_FROM` | `Pebblo <hello@localhost>` | The sender; its domain must be verified with the provider. Required in production |
| `MAIL_REPLY_TO` | empty | Where replies go, e.g. a support inbox |
| `RESEND_API_KEY` | empty | For `MAIL_DRIVER=resend` |
| `STORAGE_DRIVER` | `disk` | Where uploads and published files live: `disk` (development) or `s3` (any S3-compatible store). Production refuses `disk` |
| `STORAGE_DIR` | `.data/storage` | Folder for `disk` |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | empty, region `auto` | For `s3`, e.g. Cloudflare R2: `https://<account>.r2.cloudflarestorage.com`, region `auto` |
| `SITES_DOMAIN` | `localhost:4000` | Published apps live at `<name>.<SITES_DOMAIN>`. Production: a domain of its own (e.g. `pebblo.app` when the app is `pebblo.in`); it must not share a parent with the app or API |
| `SITES_CNAME_TARGET` | `cname.<SITES_DOMAIN>` | What custom domains point their CNAME at |
| `SITES_IP` | empty | IPv4 address for apex domains (`yoursalon.in`), which cannot use a CNAME |
| `SMTP_URL` | empty | For `MAIL_DRIVER=smtp`: `smtp://user:pass@host:587` or `smtps://…:465` |
| `PAYMENTS_PROVIDER` | `mock` | `mock` marks payments as paid without charging. `gateways` uses Razorpay (INR) and Stripe (USD). Production refuses `mock` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | empty | Razorpay API keys and webhook secret (test keys start `rzp_test_`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | empty | Stripe secret key and webhook signing secret (test keys start `sk_test_`, `whsec_`) |
| `GST_PERCENT` | `18` | GST added to INR payments. USD payments carry no GST. `0` while you are not GST-registered: nothing is added, emails drop "+ GST", and invoices are plain invoices that say the seller is not registered. The web app's `VITE_GST_PERCENT` must match (deploy/compose.yml passes the same value) |
| `SELLER_GSTIN` | empty | Your GSTIN, printed on invoices; its first two digits are your state for CGST/SGST vs IGST |
| `SELLER_NAME` | `Pebblo` | Legal name on invoices |
| `SELLER_ADDRESS` | empty | Address on invoices, lines separated by `\|` |
| `SELLER_STATE` | empty | Your state (a name from `config/gst-states.ts`) when there is no GSTIN |
| `INVOICE_SAC` | `998314` | SAC code on invoice lines; confirm it with your accountant |
| `SELLER_LUT` | empty | LUT ARN, printed on USD (export) invoices |
| `LOG_LEVEL` | `info` | Pino log level |
| `RUN_JOBS` | `true` | Run the background jobs on this server. Safe with several servers (each job runs on one at a time); set `false` for API-only replicas |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT` | empty, `NODE_ENV` | Error tracking (Sentry, GlitchTip or Bugsink). Empty: errors are only logged |
| `RELEASE` | empty | The deployed version, shown with errors. The Docker image takes it as a build argument |
| `BACKUPS` | `off` | `on`: encrypted database backups to storage every `BACKUP_EVERY_HOURS` (24). Needs `DATABASE_URL` and `pg_dump` |
| `BACKUP_ENCRYPTION_KEY` | empty | 32 random bytes, base64. Required in production with backups on. Keep a copy off the server |
| `BACKUP_S3_BUCKET` | the files bucket | A separate bucket for backups (recommended) |
| `ALERT_WEBHOOK_URL`, `ALERT_EMAILS` | empty | Where built-in alerts go: a Slack or Discord incoming webhook, and/or comma-separated emails |
| `ALERT_REPEAT_HOURS` | `6` | While a problem lasts, remind this often |
| `HEARTBEAT_URL` | empty | Pinged every minute while background jobs run (Healthchecks.io and similar), so you hear if they stop |
| `SUPPORT_EMAIL` | `MAIL_REPLY_TO` | Where Help page support messages and the website contact form are emailed (reply-to is the customer, so you answer with Reply) |
| `STAFF_EMAILS` | empty | Comma-separated emails that may post incidents on the status page (the email must be verified). Admins are included automatically |
| `ADMIN_EMAILS` | empty | Comma-separated emails that may use the admin console (pebblo-console). Each needs a verified email and, in production, two-factor sign-in |
| `ADMIN_ORIGIN` | empty | The admin console's address(es), e.g. `https://admin.pebblo.dev` (locally `http://localhost:5175`), allowed by CORS and the origin check |
| `SUPPORT_EMAILS` | empty | Comma-separated emails with the support role in the admin console: look people and projects up, confirm emails, sign out devices, resend emails, post on the status page. No revenue, payments, plan changes, suspensions, deletions, AI pausing, announcements or audit log |
| `PGLITE_DIR` | `.data/pglite` | Folder of the embedded development database (when `DATABASE_URL` is empty). `npm run dev:demo` points it at `.data/admin-demo` |
| `ADMIN_IPS` | empty | If set, only these IP addresses (comma-separated) may use the admin API |
| `METRICS_TOKEN` | empty | Bearer token for `/internal/metrics`. Empty: only private-network addresses may read it |
| `SHUTDOWN_DRAIN_MS` | `0` | On shutdown, how long readiness fails before the server stops, so the load balancer moves traffic away (compose uses 5000) |
| `AI_PROVIDER` | `anthropic` (`mock` in tests) | `anthropic` calls Claude; `mock` returns canned replies. Production refuses `mock` |
| `AI_MODEL` | `claude-opus-5-5` | Claude model for builder replies |
| `AI_TOKENS_PER_CREDIT` | `10000` | Weighted tokens one builder credit pays for (see below). Set it from your model's current price so a credit costs you well under what you charge for it. With Claude Opus 5.5 ($4 / $20 per million tokens) and the defaults, one credit costs about $0.04 (₹3.5) at most; the cheapest credit you sell (Agency, about ₹6.25) keeps a margin, and packs are priced at ₹7–9 a credit |
| `AI_OUTPUT_WEIGHT` | `5` | How many input tokens one output token counts as, for credits |
| `ANTHROPIC_API_KEY` | empty | Claude credentials (or use an `ant auth login` profile) |
| `API_PUBLIC_URL` | `http://localhost:4000` | Where browsers reach this API; the GitHub sign-in callback is `<API_PUBLIC_URL>/api/v1/integrations/github/callback` |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | empty | A GitHub OAuth app. Without them, public repos still import by link, but GitHub cannot be connected |
| `ENCRYPTION_KEY` | dev-only key | 32 random bytes, base64. Encrypts stored GitHub tokens. Required in production |
| `GITHUB_API_URL`, `GITHUB_WEB_URL`, `GITLAB_API_URL` | github.com / gitlab.com | Only change for GitHub Enterprise or a self-hosted GitLab |

## API

All routes are under `/api/v1` and speak JSON. Errors always look like
`{ "error": { "code": "limit_reached", "message": "…", "details": … } }`.
Codes: `bad_request`, `validation_failed` (with per-field `details`), `unauthorized`, `forbidden`,
`not_found`, `conflict`, `limit_reached` (402), `too_many_requests`, `internal`.

**Auth** (`modules/auth`)
`POST /auth/signup` · `POST /auth/login` · `POST /auth/login/two-factor` · `POST /auth/logout` · `GET /auth/me` ·
`POST /auth/verify-email` · `POST /auth/resend-verification` · `POST /auth/forgot-password` ·
`POST /auth/reset-password` · `PUT /auth/onboarding`

**Account** (`modules/account`)
`GET|PUT /me/profile` · `POST /me/password` · `GET /me/sessions` · `DELETE /me/sessions/:id` ·
`GET /me/logins` · `GET|PUT /me/notification-prefs` · `GET|PUT /me/appearance` · `DELETE /me` ·
`GET /notifications` · `POST /notifications/read` · `GET /me/two-factor` · `POST /me/two-factor/setup|enable|disable|recovery-codes` · `GET /me/export`

**Workspace and team** (`modules/workspaces`)
`GET /workspaces` · `GET|PATCH|DELETE /workspace` · `GET /workspace/members` · `POST /workspace/invites` ·
`POST /workspace/invites/:id/resend` · `PATCH|DELETE /workspace/members/:id`

**Projects** (`modules/projects`)
`GET|POST /projects` · `GET|PATCH|DELETE /projects/:id` · `POST /projects/:id/duplicate` ·
`GET /prompts/recent` · `GET /activity`

**Billing** (`modules/billing`)
`GET /billing/plans` (public) · `GET /billing/usage` · `GET /billing/subscription` ·
`POST /billing/subscription/{change,cancel,pause,resume}` · `POST /billing/add-ons` ·
`GET /billing/invoices` · `GET /billing/invoices/:id/pdf` · `GET|PUT /billing/details` · `GET|PUT /billing/spend-controls` ·
`GET|POST|DELETE /billing/autopay` · `POST /billing/autopay/:id/confirm` (automatic renewal)

**Builder** (`modules/builder`)
`GET|PUT /projects/:id/builder` (the builder workspace: chat, files, preview, versions) ·
`POST /projects/:id/messages` (AI reply, streamed as server-sent events)

How an AI reply works:

1. The request carries the text, mode (`plan` or `build`), the project's files and its instructions.
2. Credits follow what the AI really used. Before it starts, the server takes the minimum (plan 1, build 2, long build 3) or what reading the project costs if that is more (about 4 characters per token); not enough credits returns 402 before anything streams. Bought credits (packs) are a balance: the plan's monthly credits are spent first, then the balance goes down for good, and refunds return bought credits first. Extra AI fixes work the same way (`allowance()` in `billing/service.ts`). When the reply ends, the real cost is `ceil((input tokens + output tokens × AI_OUTPUT_WEIGHT) / AI_TOKENS_PER_CREDIT)`, where input tokens include prompt-cache writes at 1.25× and cache reads at 0.05×, never under the minimum: unused credits are given back, and anything more is charged up to what is left (the work is done, so it is not refused). The reply's `credits` is the final amount.
3. Claude's reply streams as `text` events. In build mode Claude returns file changes through a
   `write_files` tool, which the server checks (safe relative paths, sizes) before sending them on.
4. The stream ends with `done` (`edits`, `summary`, `suggestions`, `previewHtml`, `alertCrossed`) or
   `error` (`code`, `message`). On an error the credits are refunded; stopping part-way keeps the charge.
5. Every reply is logged in `ai_runs` with its credits, model and token counts, for cost tracking.

Claude settings: `claude-opus-5-5`, adaptive thinking, effort `high` for builds and `medium` for plans,
a cached system prompt, and Anthropic's refusal fallback (`fallbacks: "default"`), so a declined
request is retried on another model inside the same call.

**Launch Check** (`modules/scans`)
`GET /scans` · `POST /projects/:id/scans` · `GET /scans/:id` (report: scan, findings, history) ·
`GET /scans/:id/progress` · `GET /scans/:id/pdf` · `PATCH /scans/:id` (share link) · `POST /findings/:id/ignore` · `PATCH /findings/:id` ·
`GET /public/scans/:id` (no sign-in; summary only) · `GET /rescan-schedules` · `GET|PUT /projects/:id/rescan-schedule`

How a Launch Check works:

1. Starting one counts against the plan's monthly scans (402 when used up) and reads the project's code as the
   builder saved it. A project with no code gets a 400 and is not counted.
2. The scan runs in the background on the server. The rules run in 8 groups (the progress steps the app shows) and
   report the file, line and a snippet with any secret blanked out.
3. Score: 100 minus points per open finding (critical 8, high 5, medium 3, low 1, times 1.4). An open critical
   keeps the score at 84 or below. Category bars and the project's latest score update with it.
4. Each finding has a fingerprint (rule, file and matched text), so ignored findings stay ignored in the next scan
   even when lines move. Marking a finding fixed or ignored rescores the report straight away.
5. If a scan fails, or the server restarts mid-scan, it is marked failed and not counted.
6. Weekly re-scans (Pro and Agency) run at 9:00 in the workspace owner's time zone. The server checks every
   5 minutes for due schedules.
7. The share link shows only the score, counts and finding titles, never code, file names or snippets.

What the rules check (`src/modules/scans/engine`):

| Group | Checks |
| --- | --- |
| Secrets | Stripe, AWS, Anthropic, OpenAI, GitHub, Slack, Google and Razorpay keys and private keys in code; filled-in `.env` files; a Supabase service role key with a public (`VITE_`, `NEXT_PUBLIC_`) name |
| Database rules | Supabase tables without row-level security; policies that let anyone change data; open Firebase rules |
| Login protection | Admin access decided in the browser; hard-coded passwords; tokens in local storage |
| Payments | Razorpay or Stripe webhooks that skip the signature check; prices taken from the browser |
| Security headers | No Content Security Policy; `Access-Control-Allow-Origin: *`; files loaded over http |
| Rate limits and input | Unsanitised HTML; `eval`; sign-in, sign-up or OTP routes with no rate limit |
| Packages | A short built-in list of known-vulnerable versions (Next.js middleware bypass, lodash, minimist, jsonwebtoken, axios, node-fetch, express); no lock file |
| Deploy and store readiness | Calls to localhost; no viewport, title or description; images without alt text; leftover debug logs; installable apps without a manifest |

These are pattern checks on the code, not a full security audit. They catch the common mistakes in AI-built
apps; they can miss problems that only show when the app runs, and the package list is not a full advisory
database (the next step is to look packages up in OSV.dev).

**AI fixes** (`modules/fixes`)
`POST /findings/:id/fix` (server-sent events: `step` {index 0-3}, then `done` {fix} or `error`) · `POST /fixes/:id/apply`

How an AI fix works:

1. Each fix uses one AI fix from the plan (Free 0, Starter 1, Pro 5, Agency 20, plus bought extras); 402 when none
   are left. It is given back if the fix fails for any reason.
2. Claude gets the finding, the project's file list and its files (the finding's file first, within a size budget)
   and answers through a `propose_fix` tool with the complete new content of each changed file, a short
   explanation and a risk level. It may decline instead, for example when only the owner can rotate a key.
3. The "Testing" step re-runs the Launch Check rules on the changed code. The fix must remove the finding and
   must not add a new critical or high problem. If it fails, Claude gets the reason and one more try.
4. The fix is stored with each file's before and after. Applying it saves a new builder version (shown as an AI
   fix in Versions) and marks the finding fixed. If any file changed since the fix was written, applying is
   refused (409), so a fix never overwrites newer work.
5. Pull requests for imported apps are not built yet; those projects have no code on the server anyway.

**GitHub and imports** (`modules/github`, `modules/imports`)
`GET /integrations` · `POST /integrations/github/connect` (returns GitHub's sign-in URL) · `GET /integrations/github/callback` ·
`DELETE /integrations/github` · `GET /github/repos` · `POST /imports` {source, repoUrl} · `POST /imports/zip?fileName=` (raw zip body) ·
`POST /imports/waitlist` · `POST /fixes/:id/pull-request`

Imports stream `step` {index 0-5, detail} then `done` {project, result} or `error`, like AI fixes.

How importing works:

1. **Sources:** a GitHub repo (private ones need GitHub connected; public ones import by link without it), a public
   GitLab project, or an uploaded zip (up to 100 MB). Lovable, Bolt, Replit, v0 and Cursor projects come in through their GitHub repo.
2. **Reading the code:** the server downloads the code at the default branch (GitHub's zipball) and keeps text files only. It skips
   `node_modules`, build output, images and other binaries, files over 512 KB, and anything past 8 MB or 2,500 files. Lock files are kept as
   markers only. Sizes are checked before decompressing, and paths that try to leave the project are dropped.
3. **Analysis:** plain heuristics on `package.json` and the code find the framework, database, sign-in, payments, webhook and admin files,
   committed `.env` files and SQL tables. Each step reports what it found.
4. **Saving:** the project is created (counts against the plan's project limit, checked before downloading) and its code is saved as the
   builder document, so Launch Check and AI fixes work on it. GitHub and GitLab projects remember their repository and commit.
5. **Re-scans:** before each Launch Check of a repository project, the server pulls the latest code if the default branch moved, so merged
   fixes count. If the repository cannot be read, it scans the stored copy.

GitHub connection and pull requests:

1. **Sign-in:** it is per workspace, done by an admin through a GitHub OAuth app with the `repo` and `read:user` scopes. The one-time
   `state` is stored hashed and expires in 10 minutes. The callback only redirects back into the app. The token is stored encrypted
   (AES-256-GCM with `ENCRYPTION_KEY`). Disconnecting deletes it and revokes the grant at GitHub.
2. **Fixes on imported GitHub projects:** these open as pull requests instead of changing the Pebblo copy. The server creates a
   `pebblo/fix-…` branch from the default branch, commits each changed file and opens the pull request with the explanation and risk.
   If a file changed on GitHub since the import, it refuses (409) and asks for a new Launch Check, so a pull request never undoes newer work.
3. **Other imported projects:** fixes on zip and GitLab projects are applied to the Pebblo copy.

To set up GitHub sign-in: on GitHub, open Settings → Developer settings → OAuth Apps → New OAuth App. Set the callback URL to
`http://localhost:4000/api/v1/integrations/github/callback` (or your `API_PUBLIC_URL`). Then put the client ID and a generated secret in
`.env` as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

**Publishing** (`modules/sites`)
`GET /projects/:id/site` · `GET /sites/subdomains/:name` · `POST /projects/:id/publish` {target: subdomain, subdomain} or {target: custom} ·
`POST /projects/:id/unpublish` · `POST /projects/:id/deploys/:deployId/rollback` · `PUT|DELETE /projects/:id/domain` ·
`POST /projects/:id/domain/verify` · `PUT /projects/:id/site/primary` · `GET /internal/tls-allowed?domain=` ·
`GET /projects/:id/assets` · `PUT /projects/:id/assets?path=public/…` (raw bytes) · `DELETE /projects/:id/assets?path=` · `GET /projects/:id/assets/raw/*`

How it works:

1. **Deploys:** publishing saves the site's files as a deploy and makes it live:
   - the builder's page as `/index.html`;
   - text files in the builder's `public/` folder at the site root (`public/about.html` is `/about`, `public/styles.css` is
     `/styles.css`);
   - files people uploaded (images, fonts, PDFs, short videos; up to 10 MB each and 100 MB per project). An upload wins over a builder
     file at the same path.

   Uploads are checked against their extension (a "PNG" must start like a PNG), so a script cannot pose as an image. A deploy can
   have up to 600 files and 150 MB.

   The last 20 deploys are kept, so any of them can be put back live (rollback). Unpublishing takes the site down but keeps its
   name for the project.
2. **Serving:** this server answers requests for `<name>.<SITES_DOMAIN>` and connected custom domains before any route, so the API
   is never reachable through a site's address.
   - **Pages:** `/about` tries `/about`, `/about.html` and `/about/index.html`. Other paths without an extension show
     `/index.html`, so apps that route in the browser (`/book`) work.
   - **Missing files** are 404, using the site's own `/404.html` if it has one. `robots.txt` allows crawling unless the site has its
     own.
   - **Caching:** HTML is revalidated on every visit (ETag); other files are cached for 5 minutes. The list of live files is cached in
     memory for 30 seconds, and file contents (up to 64 MB) are kept in memory after the first read.
3. **Storage:** file contents are stored once each, by their SHA-256, under `blobs/` in storage (disk in development, an S3-compatible
   bucket in production). Publishing the same image again, or rolling back, stores nothing new. A file no deploy or upload has used
   for a day is deleted by the hourly clean-up job. Deploys published before multi-file sites still serve their single page.
4. **Images:** when a PNG, JPEG or WebP is uploaded, its size is recorded and WebP versions are made at 320, 640, 960, 1280
   and 1920 pixels wide (only those smaller than the original), plus a full-size WebP when that is at least 10% smaller.
   Sites send them from the image's own address:
   - browsers that accept WebP get the full-size WebP; others get the original (`Vary: Accept`);
   - `?w=640` gets the smallest version at least 640 pixels wide, so pages can use `srcset`.

   The AI is told each image's size and how to use `srcset` with `?w=`. Versions are stored once per distinct image, like
   other files. GIFs (often animated), SVGs, icons and images over 40 megapixels are served as they are. Two images are
   processed at a time, and a background job (`images.backfill`, every 10 minutes) handles images stored before this
   existed. Uses `sharp`.
5. **Uploads in the builder:** the Code tab has an "Uploaded files" list. The preview shows uploads through
   `/projects/:id/assets/raw/…`, which only members can open, sent with a sandboxing Content-Security-Policy so an SVG opened directly
   cannot run scripts on the API's address. The AI is told which files were uploaded and uses them by their address.
6. **Isolation:** published apps run other people's code. They live on a separate domain, so they never get Pebblo's cookies, and
   their responses drop the API's isolation headers that would block their scripts. In production the server refuses to start if
   `SITES_DOMAIN` shares a parent with the app or API.
7. **Names:** 3 to 40 characters, lower-case letters, numbers and hyphens. Names like `admin`, `login`, `billing` and `support` are
   reserved, to stop look-alike pages.
8. **Custom domains** (Pro and Agency):
   - **Records:** the person adds a TXT record `_pebblo.<domain>` with a one-time token (proves ownership) and a CNAME to
     `SITES_CNAME_TARGET` (or an A record to `SITES_IP` for an apex domain).
   - **Checking:** Verify looks both up on public resolvers (1.1.1.1, 8.8.8.8) and says which one is missing or points elsewhere.
   - **Ownership:** a verified domain belongs to one project only.
   - **Main address:** the custom domain becomes the main address, and the subdomain redirects to it (301).
   - **After a downgrade** below Pro, the custom domain stops serving and the subdomain keeps working.
9. **HTTPS:** put Caddy (or another proxy with on-demand certificates) in front of this server.
   - Before getting a certificate for a host, Caddy asks `GET /internal/tls-allowed?domain=…`. It answers 200 only for a live
     subdomain or a verified custom domain, so nobody can make you request certificates for random names.
   - Example Caddyfile:

```
{
  on_demand_tls {
    ask http://localhost:4000/internal/tls-allowed
  }
}
https:// {
  tls {
    on_demand
  }
  reverse_proxy localhost:4000
}
```

   - DNS for that setup: a wildcard `*.<SITES_DOMAIN>` A record and `cname.<SITES_DOMAIN>` both point at the proxy's IP (`SITES_IP`).

Locally, sites open at `http://<name>.localhost:4000`: browsers send `*.localhost` to your own machine without any setup.

**Email** (`lib/mailer.ts`, `modules/email`, `modules/billing/notices.ts`)

Every email has an HTML version (a table layout with inline styles, which email clients render reliably) and a plain-text version.

1. **Sent right away:** the sign-up code, password reset and team invite.
2. **Queued in `email_outbox`:** the payment receipt, "renews in 3 days", "renewal due" and "plan ended" go to the workspace's
   owners. Weekly re-scan results go to members whose notification settings have email on:
   - **Score dropped** (`rescan_drop`, when the project's "alert on drop" is on): the old and new score and up to 5 new issues,
     worst first.
   - **Weekly result** (`scan_finished`): the score and the open critical and high issues.
   - Checks someone starts by hand are not emailed: that person sees the result on screen.
   - Alerts carry `List-Unsubscribe` headers, so Gmail and others show a one-click Unsubscribe. It POSTs to
     `/api/v1/email/unsubscribe?token=…` (a signed token for that person and that kind of email) and turns off only that email.

   Each row is written in the same transaction as the change it describes, and (workspace, kind, key) is unique, so an email is
   queued exactly once even if a payment is confirmed twice or two servers roll the same period.
3. **Sending:** receipts and re-scan alerts go out right away. Everything else goes out on the 5-minute scheduler. The
   scheduler also moves ended periods forward for workspaces nobody has opened, so "renewal due" and "plan ended" are not missed.
4. **Failures:** rate limits, 5xx and network errors are retried twice within a few seconds. A queued email that still fails is
   tried again after 10 minutes, up to 5 times (`attempts`, `lastError`). Resend gets an idempotency key, so a retry after a crash
   does not send twice. A mail outage never breaks sign-up or payments: the failure is logged.

To set up Resend: add and verify your domain (it gives SPF and DKIM DNS records), create an API key, then set `MAIL_DRIVER=resend`,
`RESEND_API_KEY` and `MAIL_FROM` with an address on that domain. A sending subdomain such as `mail.yourdomain.com` keeps your main
domain's reputation separate. For SMTP providers, set `MAIL_DRIVER=smtp` and `SMTP_URL`. To see real emails locally without sending
anything, run Mailpit and use `SMTP_URL=smtp://localhost:1025`.

**Payments** (`modules/payments`)
`POST /billing/orders` {kind: plan | renewal | ai_fixes | credits} · `GET /billing/orders/:id` · `POST /billing/orders/:id/confirm` ·
`POST /webhooks/razorpay` · `POST /webhooks/stripe`

How paying works:

1. **Orders:** the app says what is being bought. The server prices it from `config/plans.ts`, adds GST on INR, and stores an order.
   INR orders go to Razorpay, USD orders to Stripe.
2. **Razorpay:** the server creates a Razorpay order; the app opens Razorpay Checkout (UPI, cards, netbanking, wallets) in Razorpay's
   window. When it succeeds, the app sends Razorpay's signature to `/confirm`. The server checks it (HMAC of order id and payment id with
   the key secret) before fulfilling the order.
3. **Stripe:** the server creates a Checkout Session and the browser goes to Stripe's page. On return, `/confirm` asks Stripe whether the
   session is paid.
4. **Webhooks:** they confirm payments even when the browser never comes back. Razorpay: `order.paid`, `payment.captured`,
   `payment.failed`. Stripe: `checkout.session.completed`, `async_payment_succeeded` / `async_payment_failed`, `expired`. Signatures are
   checked on the raw body (Stripe also rejects events older than 5 minutes). There is no session cookie; the signature is the authentication.
5. **Fulfilment** happens exactly once, whichever arrives first, in one transaction:
   - a plan starts a fresh period from today (usage counters reset), or add-ons are added;
   - a numbered invoice is written with the billing details at that moment.
6. **Invoice PDFs** (`billing/invoice-pdf.ts`, drawn by the small writer in `lib/pdf.ts`, no extra dependency):
   - INR invoices with GST are titled "Tax Invoice" and show your name, address, GSTIN and state, the buyer's details and GSTIN,
     the place of supply, the SAC code, the taxable value, the tax and the amount in words.
   - The tax is split by place of supply: the buyer's GSTIN state, else the state in their billing details, else (no address on record)
     your own state. The same state as yours gives CGST + SGST at half the rate each; another state gives IGST. Without `SELLER_GSTIN`
     or `SELLER_STATE` the invoice shows a single GST line.
   - USD invoices are titled "Invoice" and, with `SELLER_LUT`, carry the export-under-LUT note.
   - Every invoice says payments are final and not refunded.
   - The PDF is drawn from the stored invoice row (amounts, number, date and the billing details at that moment), so it never changes,
     except that your own details come from the settings above: keep them current rather than changing history.
   - Receipt emails carry the PDF as an attachment; if it cannot be drawn, the receipt still goes out.
   - The built-in PDF fonts cover Latin text only: ₹ is printed as "Rs." and other scripts (for example Hindi names) as "?". Ask
     customers to enter billing details in English letters.
7. **Invoice numbers** run without gaps per Indian financial year: `SR/2026-27/00001`, `SR/2026-27/00002`, and so on. The series row is
   locked inside the paying transaction, so numbers never repeat or skip.
8. **Renewals by hand** (automatic renewal off):
   - When a plan paid through a gateway reaches its renewal date, it becomes `past_due` and keeps working for 7 days.
   - The app shows a "Pay" banner that creates a `renewal` order. Unpaid after the 7 days, the workspace moves to Free.
   - Mock-paid plans renew by themselves.
9. **Automatic renewal** (`payments/autopay.ts`, table `payment_methods`). The owner turns it on in Billing:
   - **Saving the method:** `POST /billing/autopay {kind: card | upi}`.
     - INR, Razorpay: creates a customer and a ₹1 order with a `token` (mandate limit ₹15,000, frequency `as_presented`, 10 years);
       Razorpay Checkout opens with `recurring`. `/confirm` checks the signature, then reads the payment's `token_id` and the token's
       state. UPI mandates are often `initiated` at first, so the method stays `pending` until the `token.confirmed` webhook.
     - USD, Stripe: creates a customer and a Checkout session in `setup` mode. Back on `/app/billing?autopay=…`, `/confirm` reads the
       session's SetupIntent; the `checkout.session.completed` webhook does the same if the browser never returns.
     - Only the gateway's ids and a label ("Visa •••• 4242", "UPI AutoPay (name@bank)") are stored. A new method replaces the old one
       once confirmed, and the old one is cancelled at the gateway. `DELETE /billing/autopay` cancels the UPI mandate or deletes the card
       token (Razorpay) or detaches the card (Stripe).
   - **Charging:** the billing job (every 5 minutes) charges before it rolls periods. Razorpay charges start 2 days before the date,
     because Razorpay sends the pre-debit notice and debits about a day later (the result comes by `payment.captured` /
     `payment.failed`). Stripe charges an off-session PaymentIntent 15 minutes before the date and usually knows at once.
   - **Paid ahead:** the order (`orders.auto`, `purchase.periodEnd`) marks `subscriptions.renewal_paid_for`, and at the date the period
     rolls on as active with a normal receipt. Until then, downgrades, cancelling and pausing are refused with a message, so a paid
     period is never thrown away.
   - **Failures:** a decline (or a card that needs 3-D Secure) emails the owners once ("We could not renew your plan"), then it is tried
     once a day, at most 4 times, inside the 7-day grace period. The plan becomes `past_due` as usual, without a second "renewal due"
     email, and can be paid by hand. While a Razorpay charge is still with the bank, a manual renewal is refused, so nobody pays twice.
   - **Limits:** under RBI rules, a renewal above ₹15,000 (Pro and Agency annual in INR, with GST) cannot be charged without the
     customer approving it, so automatic renewal is not offered for it.
   - The "renews in 3 days" email says which method will be charged and how much.
   - Mock payments: `fail@upi` is refused at setup, and `decline@upi` saves a method whose charges always fail.
10. **With real payments,** `POST /billing/subscription/change` only allows changes that cost nothing more (downgrades, same price), and
   `POST /billing/add-ons` is refused (both answer 402 `payment_required`). Upgrades and add-ons go through checkout.

To set up payments for testing:
- **Razorpay:** test mode, Account & Settings → API Keys. Webhooks: `<API_PUBLIC_URL>/api/v1/webhooks/razorpay` with the events above,
  plus `token.confirmed`, `token.rejected`, `token.paused` and `token.cancelled` for automatic renewal. Recurring payments (cards and
  UPI AutoPay) must be enabled on the Razorpay account; ask Razorpay support. Before going live, try a full cycle in test mode: the
  docs give different debit delays for cards and UPI. The ₹1 setup payment is a real charge and, like every payment, is not refunded
  (the refund policy is "no refunds once paid").
- **Stripe:** test mode, Developers → API keys. Webhook endpoint: `<API_PUBLIC_URL>/api/v1/webhooks/stripe`, with
  `payment_intent.succeeded` and `payment_intent.payment_failed` added for automatic renewal. Locally, `stripe listen
  --forward-to localhost:4000/api/v1/webhooks/stripe` prints the `whsec_` secret.
- **Then:** set `PAYMENTS_PROVIDER=gateways` and the keys in `.env`. Webhooks need a public URL, for example through a tunnel; without
  them, payments still complete through `/confirm` while the browser is open.

Response shapes match the frontend types in `src/types` of pebblo-frontend, so each mock service can be swapped
for an HTTP one without component changes (see the frontend README, "To swap a service for the real API").

## Running in production

The full stack (Postgres, migrations, the API and Caddy in front of the app, API and published sites) is in
[`deploy`](deploy/README.md), with a Dockerfile here for the API and a GitHub Actions workflow in `.github/workflows/ci.yml`.
The web image (Dockerfile and Caddyfile) is in pebblo-frontend, cloned next to this repository.

- **Health:** `GET /health` (the process is up) and `GET /health/ready` (the database answers; 503 while shutting down).
- **Request IDs:** every response has `X-Request-Id`, taken from the proxy's header when it sends one. It is in every log line
  for that request, and 500 errors return it as `error.requestId` so support can find the log.
- **Background jobs** (`src/jobs`): checks cut off by a crash (every minute), weekly re-scans and billing (every 5 minutes),
  WebP versions of older images (every 10 minutes), and stored-file clean-up (hourly). Each tick takes a lease in the `job_leases` table, so with several servers each job runs
  on one of them; a crashed server's lease runs out after 10 minutes.
- **Launch Checks across restarts:** a check runs on the server that started it and updates its heartbeat every 30 seconds.
  One with no heartbeat for 2 minutes was cut off (crash or redeploy): any server marks it failed and gives the scan back.
  A finished check never overwrites one already marked failed.
- **Shutdown:** on SIGTERM, readiness fails, the jobs stop, and running checks get 20 seconds to finish.
- **Metrics** (`src/ops/metrics.ts`): Prometheus format at `GET /internal/metrics`. It covers requests by route pattern, site
  requests, job runs and health, the email queue, running checks, the last backup, sites and plans, and Node.js process
  numbers. Database figures are read at most every 15 seconds.
- **Plan changes** (`src/modules/billing`): upgrades apply at once (paid at checkout with real payments). Downgrades, including annual to monthly and down to Free, are kept as `pendingPlan`/`pendingCycle` and apply when the period ends, with nothing charged; the subscription shows them as `scheduledChange`. Choosing the current plan again, cancelling or upgrading calls a scheduled downgrade off.
- **Support** (`src/modules/support`): the Help page uploads files to `PUT /support/attachments?name=` (images, PDFs, text, logs, zips, short videos; 10 MB each, 20 MB per message), then sends `POST /support/tickets`. Each message gets a reference (`SR-XXXXXX`), is emailed to `SUPPORT_EMAIL` with the files attached and reply-to set to the customer, and a receipt goes to the customer. Messages the mail provider refuses are retried by the `support` job (every 5 minutes, up to 5 times), and the `support_undelivered` alert fires if one has waited over 30 minutes. Files uploaded but never sent are removed after a day. `POST /help/articles/:id/feedback` keeps each person's latest "Was this helpful?" answer.
- **In-app notifications** (the bell; `src/modules/notifications`): one row per person per event, written in the same transaction as the change, and never twice for the same event (`key`). Sources: finished Launch Checks and weekly score drops, fix pull requests and publishing (to teammates, not the person who did it), builder credits passing the workspace's alert level (once per period), billing notices from the email outbox (renewal due or soon, automatic renewal failed, plan ended; owners and admins only), and role changes. Each person's "In app" switches in Settings → Notifications are followed. `GET /notifications` returns the newest 50 in the current workspace; `POST /notifications/read` marks the given ids, or all. The `notifications.prune` job removes them after 90 days. The app checks for new ones every minute.
- **Two-factor sign-in** (`src/modules/auth/two-factor.ts`, `src/lib/totp.ts`): authenticator-app codes (RFC 6238: SHA-1, 30 seconds, 6 digits, one step of clock drift allowed). Setting up needs the password; the secret is sealed with `ENCRYPTION_KEY`; the first code turns it on, signs out other devices and returns 10 one-time recovery codes (only hashes are kept). With it on, `POST /auth/login` answers `{twoFactor: {challenge}}` and sets no cookie; `POST /auth/login/two-factor {challenge, code}` signs in with an app code or a recovery code. Challenges are signed, last 5 minutes and stop working if the password changes; each app code works once; 5 wrong codes lock the code step for 15 minutes. Turning it off or making new recovery codes needs a code. Each change (and each recovery-code sign-in) emails the account owner.
- **Deleting a workspace** (`DELETE /workspace {confirm: name}`, owner only): automatic renewal is cancelled at Razorpay or Stripe first, then the workspace and everything in it is deleted (projects, versions, reports, live sites, invites, the plan, with no refund). Other members get an email. Invoices are kept for GST records (about 8 years): they are detached from the workspace, with its name added to who was billed. If it was the owner's last workspace, they get a fresh empty one. Deleting the account (`DELETE /me`) deletes owned workspaces the same way, then the person's support files.
- **Launch Check report PDF** (`GET /scans/:id/pdf`, `src/modules/scans/report-pdf.ts`, any member, finished checks only): A4 pages drawn with `lib/pdf.ts`: project, date (IST), score, a one-line verdict, open counts by severity, scores by category, then every open finding with what is wrong, why it matters and how to fix it, followed by the fixed and ignored lists (with reasons). Code snippets are left out so the file is safe to share. Grey levels mark severity, so it prints well in black and white.
- **Data export** (`GET /me/export`): a ZIP (`src/lib/zip.ts`) of the account (profile, settings, devices, sign-ins, prompts, support messages), the current workspace (members, plan, activity), each project with its code and Launch Check reports, and for owners and admins billing details, the invoice list and invoice PDFs. Passwords, two-factor secrets, session tokens, GitHub tokens and payment tokens are never included. 3 exports per 10 minutes.
- **Marketing site forms** (`src/modules/public`, no sign-in): `POST /public/contact` becomes a support ticket with no account (same inbox, retries and alert; nothing is emailed to the typed-in address, since anyone could type someone else's). `POST /public/waitlist` adds an address to the `waitlist` table with source `site:<form>`, once. Both have a hidden `website` field: bots that fill it get a normal answer and nothing is saved. Limits: 3 contact messages and 5 waitlist joins per 10 minutes per visitor.
- **Free Quick Check** (`POST /public/quick-check {url}`): looks at a live site from the outside, the way anyone could: HTTPS and the http→https redirect, security headers (HSTS, CSP, frame, nosniff, version banners), session cookie flags, secret keys in the page and up to 8 same-site scripts (Stripe, AWS, OpenAI, Anthropic, GitHub, private keys, Supabase service-role JWTs; keys are named, never shown), a public `.env` or `.git/config`, title/description/social tags, the phone viewport, and slow pages or heavy scripts. Only host names are accepted (no IPs, ports, `localhost` or internal names), and every connection is checked again when it opens (`src/lib/public-fetch.ts`), so private networks and cloud metadata addresses cannot be reached, even through redirects or DNS tricks. Bodies are capped at 3 MB, 5 checks per 10 minutes per visitor, 4 at once, and each site is checked at most once per 10 minutes (repeats get the cached answer).
- **Admin console API** (`src/modules/admin`, used by the separate pebblo-console app): everything under `/api/v1/admin`. A guard checks every request: the account is in `ADMIN_EMAILS` with a verified email, has two-factor sign-in on (production), signed in less than 12 hours ago, and comes from `ADMIN_IPS` when set; answers are never cached. It reads the business overview (users, plans, monthly recurring revenue, revenue, health), users (search, devices, sign-ins, payments), workspaces (usage, members, projects, orders, invoices), orders, published sites, support messages and system state (jobs, backups, alerts, unsent emails). It can suspend and unsuspend accounts (optionally taking their sites down), sign someone out everywhere, confirm an email, reset two-factor sign-in, give credits or AI fixes, give a complimentary plan until a date (status `cancelling`, no payment method, so the normal period end moves it to Free; refused while they pay) or end it, take sites down or restore them, and send a stuck email again. Admins cannot suspend themselves or another admin. Every change is written to `admin_audit` (who, what, target, details, IP).
  It also shows AI usage and estimated Claude cost (per day, model and workspace, prices in `src/config/ai-prices.ts`, with 24-hour spikes) and can pause AI for a workspace (`ai_paused`: the builder and AI fixes refuse with 403); cancel a paid plan's renewal, undo that, or schedule a cheaper plan from the next renewal (never charges, never moves up); export a person's data (ZIP) or delete their account (the admin types the email to confirm); export invoices for a date range as CSV for GST; month-by-month growth (sign-ups, first Launch Check, free→paid, MRR, revenue, cancellations); every project with its Launch Check history; the waitlist (CSV export); and announcements by email to everyone, paying, free or team customers (product news only to people who turned it on; service notices to all), sent a batch a minute by the `announcements` job. Status page changes by staff are audited too. `SUPPORT_EMAILS` gets a limited role (see the table above).
- **Admin demo data**: `npm run demo:admin` builds a separate embedded database (`.data/admin-demo`, never your normal `.data/pglite`, never a `DATABASE_URL`) with about 260 made-up customers (@example.com), teams, payments, projects, Launch Checks, AI usage, waitlist, support messages, incidents and announcements, and asks for a password for each `ADMIN_EMAILS` account there. `npm run dev:demo` runs the API on it.
- **Status page** (`src/modules/status`): `GET /api/v1/status` is public: each part's state now, 90 days of daily uptime, and open and past incidents. Each minute the alerts job records every part as up, degraded or down (from its checks plus the AI builder's recent failure rate) in `status_days`; minutes nobody recorded count as down. Staff (`STAFF_EMAILS`) post incidents with `POST /status/incidents`, `POST /status/incidents/:id/updates` and `DELETE /status/incidents/:id`. Responses are cached for 30 seconds per server.
- **Alerts** (`src/ops/alerts.ts`): the `alerts.check` job (every minute, one server) checks backups, job health, the
  email queue, stuck checks and storage. It sends start, reminder and "fixed" messages to `ALERT_WEBHOOK_URL` and
  `ALERT_EMAILS`, then pings `HEARTBEAT_URL`. Job health (last success, failures in a row, last error) is kept in
  `job_leases`, so every server sees the same view.
- **Error tracking** (`src/lib/error-reporter.ts`): 500s, failed jobs and crashed checks go to Sentry when `SENTRY_DSN` is
  set. Each report has the request ID, route and user ID. Emails, cookies, secrets, bodies and IPs are removed first
  (`scrubEvent`), including from the source lines Sentry attaches.
- **Backups** (`src/ops`): a daily `db.backup` job, and `node dist/ops/backup-cli.js backup | list | verify | restore` by hand.
- **Confirmed email required.** Until someone enters the emailed code, the API refuses changes outside their own account (`403 email_unverified`): no builder runs, AI fixes, publishing, invites, imports or payments. Reading, account settings, notifications and support stay open (`src/plugins/verified.ts`). The app shows a banner linking to the code page.
- **Changing the email needs the current password**, and the old address gets a notice, so a stolen session cannot quietly move the account to another address.
- **Pausing** (`POST /billing/subscription/pause`, owners, active paid plans only). The paid period carries on; when it ends the pause starts: the workspace runs on Free limits with everything kept, nothing is charged (no renewal, no AutoPay), and the plan is remembered (`pause` in the subscription). Resuming before the start just carries on; after it, `POST /billing/subscription/resume` buys the plan again (402 with real payments: pay at checkout, which starts a fresh period). After 3 months without resuming the workspace stays on Free and gets a "pause ended" email.
- **Billing details** (`PUT /billing/details`) are optional; invoices are issued without them. Individuals in India give a name, country and state (the state sets CGST + SGST or IGST). A business (company or GSTIN) and any buyer outside India must also give a street address, city and postal code, so the invoice shows who was billed. Each invoice keeps a copy of the details at the time.
- **Moderation** (`src/modules/moderation`, `src/ops/admin-cli.ts`): `node dist/ops/admin-cli.js` (locally `npm run admin --`) with `site <address|id>` (owner and status), `takedown <address|id> --reason "…" [--quiet]`, `restore <address|id>`, `suspend <email> --reason "…" [--sites]` and `unsuspend <email>`. A taken-down site answers 451 with a "taken down" page on its subdomain and custom domain, and cannot be published or rolled back; the owners and admins are emailed the reason. A suspended account is signed out everywhere and cannot sign in (also at the two-factor step); `--sites` also takes down the sites in workspaces they own. Reports come through the website's contact form at `/contact?topic=abuse` (marked "[Abuse report]" in the support ticket). With the embedded dev database, stop the server before running the command (only one process can open it); with Postgres it runs alongside.
  Dumps are encrypted before upload. See [deploy/README.md](../deploy/README.md#backups) for keeping the key safe and testing
  restores.

## Security model

- **Sessions:** a random 256-bit token in an `httpOnly`, `SameSite=Lax` cookie (`Secure` in production).
  Only its SHA-256 is stored, so a database leak does not expose live sessions. Each device is a row,
  which powers the sessions list and "sign out other devices".
- **CSRF:** state-changing requests must come from an `APP_ORIGIN` origin; bodies must be JSON.
- **Passwords:** argon2id (OWASP settings). Unknown emails take the same time as wrong passwords.
  Changing or resetting a password signs out the other devices.
- **Codes and links:** stored hashed, expire in 30 minutes, single use; 5 wrong codes lock the code.
- **Rate limits:** login 10/min, sign-up 5/min, reset 5/min, verification 10/min, invites 20/hour.
- **Workspaces and roles:** every query is scoped to the caller's workspace (pick one with the
  `x-workspace-id` header). Roles: viewer (read) < editor (projects) < admin (team, spending) < owner (plan, payments).
- **Money:** prices come from `config/plans.ts` on the server, never from the request. Credit charges
  lock the usage row in a transaction, so parallel requests cannot overspend the plan or the cap.

## Status

The frontend uses this API with `npm run dev:api` (see the frontend README).

Done: foundation, auth, account settings, workspaces and team, projects, billing and usage, the builder with its Claude-powered AI replies, Launch Check (scans, findings, sharing, weekly re-scans), AI fixes (written by Claude, tested against the rules, applied as builder versions), importing from GitHub, GitLab and zips (with GitHub sign-in and fixes opened as pull requests), payments with Razorpay and Stripe (signed webhooks, automatic renewal on a saved card or UPI AutoPay, or pay-to-renew, gapless GST invoice numbers), email through Resend or SMTP, and publishing (subdomains, custom domains checked by DNS, deploys with rollback, multi-file sites with uploads), and the production setup (Docker images, Caddy with on-demand HTTPS, CI, background jobs that are safe on several servers, error tracking, encrypted database backups with tested restores, metrics and alerts).
206 tests cover these, including the builder, the Claude provider for replies and fixes (run against recorded event streams, no network), the Launch Check rules on a deliberately leaky sample app, the fix flow (tested, applied, refused over newer code, refunded on failure), GitHub sign-in, imports and pull requests against a fake GitHub, payments (Razorpay signatures, Stripe sessions and webhooks against fakes, renewals, gapless invoice numbers under parallel payments), and email (Resend requests, retries, escaping, receipts and renewal emails sent exactly once and retried after a failure, re-scan alerts, notification settings and one-click unsubscribe), and publishing (serving by host, isolation headers, rollback, reserved and taken names, custom domains verified against a fake DNS, the TLS check, plan downgrades, uploads, multi-page sites, storage de-duplication and clean-up, image versions and how they are chosen), job leases, interrupted-check recovery, request IDs, error reports (scrubbing, and a fake Sentry server), backups (encryption, failures, schedule, retention), storage listing, metrics (token, route patterns, job health) alerts (start, reminder, fixed, heartbeat) the status page (uptime counting with gaps, health from checks, staff-only incidents, updates and resolving), scheduled downgrades, invoice PDFs (GST split by place of supply, amounts in words, the file structure, receipt attachments, privacy), automatic renewal (saving cards and mandates against fake Razorpay and Stripe, charging ahead of the date, webhooks, declines, retries, the ₹15,000 limit, turning it off), and support messages (attachments, ownership, retries, the alert, clean-up) and article feedback, the contact form and waitlist (bots, duplicates), and the Quick Check (findings on fake sites, private addresses refused at connect time, caching), two-factor sign-in (RFC test vectors, the code step, code reuse, recovery codes, lock-out, expired and stale challenges), workspace deletion (owner only, invoices kept, members told, no empty workspace left by account deletion) and the data export (contents, roles, no secrets), the Launch Check report PDF (contents, no keys, members only, unfinished checks refused), notifications (who gets each kind, the in-app settings, no repeats, reading, workspace scoping, clean-up), credits charged from the AI's token use (refunds, extra charges capped at what is left, large projects refused up front), moderation (takedown, republish blocked, restore, suspension and its sign-in block), and bought credits and AI fixes (used up for good across periods, refunds, the monthly cap). They also cover cross-workspace isolation, roles, plan limits and credit races.

Not built yet, in suggested order:

1. **More integrations:** GitLab sign-in for private projects and merge requests; showing a pull request's merged or closed state (GitHub webhooks); Supabase connect; env var storage (encrypted); Slack.
2. **Payments, next steps:** a full test-mode run of automatic renewal against the real Razorpay and Stripe; netbanking e-mandates and approval of renewals above ₹15,000; a Unicode font for invoices (Hindi names, the ₹ sign).
3. **Email, next steps:** emails for fix pull requests and low credits (both already have a switch in notification settings); bounce and complaint webhooks.
4. **Publishing, next steps:**
   - AVIF versions of images, and adding `srcset` to existing pages automatically;
   - a CDN in front of published sites;
   - abuse reports and taking a site down;
   - an apex-to-www redirect;
   - re-checking connected domains now and then, in case the DNS changes.
5. **Ops, next steps:** status page subscriptions (email or RSS when incidents change) and scheduled maintenance; point-in-time recovery (WAL archiving) for databases that change a lot; running Launch Checks on separate workers once they get heavy; a per-workspace AI spend report from `ai_runs`; real-time collaboration in the builder; OAuth sign-in (Google, GitHub); exports of every workspace at once, made in the background for very large accounts.

Known notes:
`npm audit` reports 4 moderate issues inside `drizzle-kit`, a development-only tool.
