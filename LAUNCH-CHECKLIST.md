# Pebblo launch checklist

Work top to bottom. Each step says what to do, where, and how to check it worked. Tick the box when it's done.
Paths are in this repository (pebblo-backend) unless they start with pebblo-frontend.
Settings named `LIKE_THIS` go in `deploy/.env` on the server (copied from `deploy/.env.example`) unless the step says otherwise.
Never commit `deploy/.env` or share it.

**Accounts you need:** a domain registrar, a server (any Linux VPS with Docker), Cloudflare R2 (or S3), Resend (or another
mail provider), Razorpay, Stripe (only if you sell in USD), Anthropic, Sentry (optional), an uptime monitor (UptimeRobot or
Better Stack) and a heartbeat monitor (Healthchecks.io).

---

## 1. Business and legal (start first: these take the longest)

**No company?** You can launch as an individual: Razorpay with your PAN, prices in INR only, and no GST while your
turnover stays under the GST threshold (₹20 lakh a year for services in most states). Ask a CA to confirm this for you.
Set `CURRENCIES=INR` and `GST_PERCENT=0` in `deploy/.env`: the app then charges and shows no GST, hides USD and Stripe,
and invoices say "The seller is not registered under GST". When you register for GST, set `GST_PERCENT=18` and
`SELLER_GSTIN`; to sell in USD, register a business, get Stripe and set `CURRENCIES=INR,USD`.
Optional, free and quick: **Udyam registration** (udyamregistration.gov.in, with Aadhaar and PAN). With a
**Shop & Establishment** certificate it makes you a sole proprietor, which Razorpay asks two such documents for.

- [ ] **Your details in the legal pages.** In pebblo-frontend `src/config/site.ts`, replace every `[bracketed]` value under `legal`:
  your name or company name (as an individual, e.g. "Your Name (trading as Pebblo)"), address, city for disputes,
  Grievance Officer name and email (you can be your own), hosting provider and region, file storage provider, email
  provider. This address is public on the legal pages and on every invoice.
  - Check: open `/legal/terms` and `/legal/privacy`. The yellow "draft" notice is gone.
- [ ] **Invoice details**, the same as above: `SELLER_NAME`, `SELLER_ADDRESS` (lines separated by `|`), `SELLER_STATE`.
  Only once GST-registered: `SELLER_GSTIN`, and `SELLER_LUT` if you export services under LUT.
- [ ] **Ask your CA** to confirm: whether you need GST registration yet, how to declare this income (individual or
  proprietor), the SAC code (`INVOICE_SAC`, default `998314`) and the invoice layout (download one in staging, step 8).
- [ ] **Lawyer review** of `/legal/terms`, `/legal/privacy`, `/legal/refunds` ("no refunds once paid") and `/legal/shipping`.
  Razorpay checks these pages during approval, so finish them before step 4.
- [ ] **Contact email** shown on the site and legal pages: `CONTACT_EMAIL` in `deploy/.env`.

## 2. Prices and AI costs

- [ ] **Final prices**, identical in **both** files: `src/config/plans.ts` (what is charged) and
  pebblo-frontend `src/config/plans.ts` (what is shown). Plans: Free, Starter ₹499 / $7, Pro ₹1,499 / $19, Agency ₹4,999 / $59.
  Credit packs: ₹899 / $10, ₹2,399 / $27, ₹6,999 / $79. Extra AI fix ₹299 / $4. Annual = 10 months charged.
  - If you change a price, run the tests (step 9); some check exact amounts.
- [ ] **Decide the builder model.** `AI_MODEL=claude-opus-5-5` (best quality; one credit costs you up to about ₹3.5) or
  `claude-sonnet-5-5` (about half the cost). With Opus, Agency annual keeps only about 30% margin if every credit is used.
- [ ] **Credit rate.** Leave `AI_TOKENS_PER_CREDIT=10000` and `AI_OUTPUT_WEIGHT=5` unless you change the model or prices.
- [ ] **Anthropic spending limit.** In the Claude Console (console.anthropic.com → Settings → Limits), set a monthly limit
  and an email alert. Create a separate API key for production: `ANTHROPIC_API_KEY`.

## 3. Domains and DNS

Use **two different domains**: one for the app and API, another for published sites (so a published site can never read
your app's cookies; the API refuses to start otherwise).

- [ ] Set `APP_DOMAIN` (e.g. `pebblo.dev`), `API_DOMAIN` (e.g. `api.pebblo.dev`), `ADMIN_DOMAIN` (e.g. `admin.pebblo.dev`), `SITES_DOMAIN` (e.g. `pebbloapps.dev`).
- [ ] DNS **A records** (and AAAA if the server has IPv6) to the server for `APP_DOMAIN`, `API_DOMAIN`, `ADMIN_DOMAIN` and `*.SITES_DOMAIN`.
- [ ] `SITES_CNAME_TARGET` (e.g. `cname.pebbloapps.dev`, with its own A record to the server) and `SITES_IP` (the
  server's IP), which customers use for their own domains.
- [ ] `APP_ORIGIN=https://<APP_DOMAIN>`, `API_PUBLIC_URL=https://<API_DOMAIN>`, `ACME_EMAIL` (certificate expiry notices).
  - Check: `nslookup <APP_DOMAIN>` and `nslookup test.<SITES_DOMAIN>` both return the server's IP.

## 4. Payments

**Razorpay (INR)**
- [ ] Complete KYC and get the account **activated** for live payments (this can take days; it reviews your website and
  legal pages). As an individual, choose the individual / unregistered business type and "I don't have GST"; it asks
  for your PAN, an ID proof and a bank account in your name. International cards usually need a registered business.
- [ ] Ask Razorpay support to enable **recurring payments** (cards and UPI AutoPay), needed for automatic renewal.
- [ ] Create **live** API keys: `RAZORPAY_KEY_ID` (starts `rzp_live_`), `RAZORPAY_KEY_SECRET`.
- [ ] Add a webhook: URL `https://<API_DOMAIN>/api/v1/webhooks/razorpay`, events `order.paid`, `payment.captured`,
  `payment.failed`, `token.confirmed`, `token.rejected`, `token.paused`, `token.cancelled`. Copy its secret to
  `RAZORPAY_WEBHOOK_SECRET`.

**Stripe (USD): skip for now.** Stripe India is invite-only and doesn't take individuals for international payments.
Leave `CURRENCIES=INR` until you have a registered business and a Stripe account.
- [ ] Activate the account; create a live secret key: `STRIPE_SECRET_KEY` (starts `sk_live_`).
- [ ] Add a webhook endpoint: `https://<API_DOMAIN>/api/v1/webhooks/stripe`, events `checkout.session.completed`,
  `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`,
  `payment_intent.succeeded`, `payment_intent.payment_failed`. Copy the signing secret to `STRIPE_WEBHOOK_SECRET`.

- [ ] `PAYMENTS_PROVIDER=gateways`, `CURRENCIES=INR` and `GST_PERCENT=0` (or `INR,USD` and `18` once you have Stripe and
  a GSTIN).

Do the staging trial (step 8) with **test** keys first, then switch to live keys.

## 5. Email

- [ ] In Resend (or your provider), add a sending domain such as `mail.<your domain>` and add the **SPF** and **DKIM** DNS
  records it shows. Wait until it says "verified".
- [ ] Add a **DMARC** record on the main domain: TXT `_dmarc` with `v=DMARC1; p=none; rua=mailto:<your address>`
  (move to `p=quarantine` after a few weeks of clean reports).
- [ ] `MAIL_DRIVER=resend`, `RESEND_API_KEY`, `MAIL_FROM="Pebblo <hello@mail.<your domain>>"`, `MAIL_REPLY_TO`,
  `SUPPORT_EMAIL` (where Help page messages go).
  - Check (in staging): sign up with a Gmail address. The code arrives in the inbox, not spam, and "Show original" shows
    SPF, DKIM and DMARC as PASS.

## 6. Database, storage, backups and secrets

- [ ] **Supabase (database only):** follow "Database on Supabase" in `deploy/README.md`: a Pro project in Mumbai, the
  **Session pooler** connection string in `DATABASE_URL` with `?sslmode=verify-full&sslrootcert=/certs/supabase-ca.crt`,
  the CA certificate in `deploy/certs/supabase-ca.crt`, and Enforce SSL on. Use a password of letters and digits only.

- [ ] Cloudflare R2: create a bucket for files (`S3_BUCKET`) and an API token for it: `S3_ENDPOINT`
  (`https://<account>.r2.cloudflarestorage.com`), `S3_REGION=auto`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `STORAGE_DRIVER=s3`.
- [ ] A **second bucket** for backups, with versioning or object lock, and a key that only this server has: `BACKUP_S3_BUCKET`.
- [ ] Generate three secrets, each with this command (run it three times):

  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ```

  Use them for `ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_KEY`.
- [ ] **Save `BACKUP_ENCRYPTION_KEY` in your password manager.** Without it, no backup can ever be restored.
- [ ] `BACKUPS=on`.
- [ ] GitHub sign-in for importing private repos (optional): create a GitHub OAuth app with callback
  `https://<API_DOMAIN>/api/v1/integrations/github/callback`, then set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

## 7. Server, monitoring and first start

- [ ] A Linux server with Docker and Docker Compose, ports 80 and 443 open, nothing else using them.
- [ ] Clone pebblo-backend, pebblo-frontend and pebblo-console side by side on the server, then in pebblo-backend create `deploy/.env` from `deploy/.env.example` and fill in everything above.
- [ ] Error tracking (optional but recommended): two Sentry projects, `SENTRY_DSN` (API) and `VITE_SENTRY_DSN` (web app);
  `RELEASE` set to a version name for each deploy.
- [ ] Alerts: `ALERT_EMAILS` and/or `ALERT_WEBHOOK_URL` (Slack or Discord), `HEARTBEAT_URL` (Healthchecks.io check expecting a
  ping every minute), `STAFF_EMAILS` (who can post incidents on `/status`).
- [ ] Admin console: `ADMIN_EMAILS` (your email), two-factor sign-in turned on for that account, optionally `ADMIN_IPS`.
  - Check: `https://<ADMIN_DOMAIN>` signs you in and shows the overview; a non-admin account gets "Not an admin account".
- [ ] Start everything:

  ```powershell
  docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
  ```

  - Check: `https://<API_DOMAIN>/health/ready` answers OK, and `https://<APP_DOMAIN>/` loads with a valid HTTPS padlock.
  - If the API exits at once, read why: `docker compose -f deploy/compose.yml --env-file deploy/.env logs api`. It refuses
    to start in production with missing or unsafe settings and says which.
- [ ] Uptime monitor on `https://<API_DOMAIN>/health/ready` and `https://<APP_DOMAIN>/`.
- [ ] Check the bottom-left "Developer switch" button is **not** on the production site (it only appears in development
  builds, so seeing it means the wrong build was deployed).

## 8. Staging trial run (test keys, before real customers)

Run steps 3–7 once on a staging copy (e.g. `staging.<your domain>`) with **Razorpay and Stripe test keys**, then repeat
the quick checks on production. Use test card and UPI details from the Razorpay and Stripe docs only.

- [ ] **Sign-up:** sign up, don't enter the code; the banner shows and "Create app" is refused with "Confirm your email
  first". Enter the code from the email; the banner goes away.
- [ ] **Builder:** build a small app. Credits go down by a sensible amount; the preview works (this also checks the
  security headers; open the browser console and look for "Content-Security-Policy" errors).
- [ ] **Payment:** buy Starter in INR. Checkout and the receipt show no GST line (with `GST_PERCENT=0`), and the invoice PDF
  says the seller is not registered under GST; check it with your CA. The site shows no currency switch and no
  mention of Stripe or USD.
- [ ] **Webhook:** in the Razorpay and Stripe dashboards, the webhook deliveries show success (200).
- [ ] **Automatic renewal:** turn it on with a test card and test UPI; confirm it shows as active.
- [ ] **Pause and resume:** pause the plan, then (on staging only) wait for the period to end, or have a developer move the period end into the past in the staging database;
  check "Paused until…", then resume through checkout.
- [ ] **Launch Check and AI fix:** import a sample repo, run a Launch Check, open one AI fix as a pull request.
- [ ] **Publish:** publish an app to `<name>.<SITES_DOMAIN>`; it loads over HTTPS. Add a custom domain you own and follow
  the DNS steps shown.
- [ ] **Backups:** take one and restore-test it:

  ```powershell
  docker compose -f deploy/compose.yml --env-file deploy/.env run --rm api node dist/ops/backup-cli.js backup
  ```

  ```powershell
  docker compose -f deploy/compose.yml --env-file deploy/.env run --rm api node dist/ops/backup-cli.js verify latest
  ```

- [ ] **Moderation tool:** look up the site you published:

  ```powershell
  docker compose -f deploy/compose.yml --env-file deploy/.env run --rm api node dist/ops/admin-cli.js site <name>.<SITES_DOMAIN>
  ```

- [ ] **Alerts:** stop the API for 3 minutes (`docker compose ... stop api`) and confirm the uptime monitor and heartbeat
  both alert you; start it again.
- [ ] **Delete** the test accounts from Settings → Danger zone.

## 9. Final checks on the code before each release

Run on your computer from the project folder:

```powershell
npm --prefix backend run typecheck; npm --prefix backend test
```

```powershell
Set-Location frontend; npm run build; npm test; npx playwright test; Set-Location ..
```

All must pass. Then redeploy with the same `up -d --build` command from step 7.

## 10. Launch day

- [ ] Switch staging-tested settings to **live** keys on production (Razorpay, Stripe), redeploy, and make one small real
  purchase yourself (Starter), then check the invoice.
- [ ] Optional announcement bar: set `announcement` in pebblo-frontend `src/config/site.ts` (only announce what the app really does).
- [ ] Watch Sentry, the alerts channel and the Anthropic usage page closely for the first 48 hours.

## 11. First customers (the 7-day Launch Check experiment)

- [ ] Landing promise: "Free Launch Check for your Lovable, Bolt or GitHub app. Find data leaks and payment bugs before
  your users do. Fixes arrive as pull requests."
- [ ] Post in r/lovable, r/vibecoding, r/SaaS, Indie Hackers, the Lovable and Bolt Discords, and Indian founder groups;
  offer 20 free scans.
- [ ] **Go** if: 50 or more scans requested, 15% or more find a serious issue, **5 or more people pay within 14 days**.
  **Rethink** if 2 or fewer pay: try agencies (Agency plan) or Indian small businesses (UPI and GST apps) instead.

## Monthly

- [ ] Restore-test a backup (`backup-cli.js verify latest`).
- [ ] Check AI cost vs revenue: Anthropic usage page against your payments. If credits cost you more than about half of
  what you charge for them, raise prices or `AI_TOKENS_PER_CREDIT`, or switch models.
- [ ] Review `/app/status` incidents, Sentry errors and support tickets.
