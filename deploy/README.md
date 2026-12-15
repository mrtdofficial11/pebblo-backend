# Deploying Pebblo

One machine runs everything with Docker Compose:

- **Database:** Supabase (or any hosted Postgres 17) through `DATABASE_URL`. A local **postgres** container, kept in a
  volume, is optional: `--profile local-db`.
- **migrate:** applies migrations, then exits. The API starts only after it succeeds.
- **api:** the backend (`Dockerfile` in this repository).
- **web:** Caddy, holding the built web app. It serves the app, proxies the API, and serves published sites with HTTPS.

## Domains and DNS

Use four names, with published sites on a **separate domain** so they can never read the app's cookies (the API refuses
to start otherwise):

| Setting | Example | DNS |
| --- | --- | --- |
| `APP_DOMAIN` | `pebblo.example.com` | A/AAAA to the machine |
| `API_DOMAIN` | `api.pebblo.example.com` | A/AAAA to the machine |
| `ADMIN_DOMAIN` | `admin.pebblo.example.com` | A/AAAA to the machine (the admin console, pebblo-console) |
| `SITES_DOMAIN` | `pebblo-sites.example.net` | `*.pebblo-sites.example.net` A/AAAA to the machine |

Customers' own domains point at `SITES_CNAME_TARGET` (a CNAME) or `SITES_IP` (an A record). Caddy gets a certificate for
a site's address the first time someone visits it, but only after the API confirms it is a live site
(`/internal/tls-allowed`, which is not reachable from outside). That stops strangers from making Caddy request
certificates for any name.

## Security headers

The web app is served with HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options: DENY` and a Content-Security-Policy (all in the `Caddyfile` of pebblo-frontend). The policy is deliberately open for scripts, styles and requests, because the builder preview is built from the app's own page and browsers apply the app's policy to it: the apps people build need inline scripts, CDNs and outside APIs. It still blocks plugins, `<base>` hijacking, plain-http loads and other sites framing the app. Moving the preview to its own address would allow a strict script policy. `vite preview` sends the same header (read from `Caddyfile`), so the end-to-end tests check the builder works under it; if you change the policy, run them.

## First start

Clone both repositories side by side, and run every command below from `pebblo-backend`:

```bash
git clone https://github.com/mrtdofficial11/pebblo-backend.git
git clone https://github.com/mrtdofficial11/pebblo-frontend.git
cd pebblo-backend
cp deploy/.env.example deploy/.env
```

The web image is built from `../pebblo-frontend`; set `FRONTEND_DIR` in `deploy/.env` if it is somewhere else.

Fill in `deploy/.env`: domains, `DATABASE_URL`, `ENCRYPTION_KEY`, mail, payment, Anthropic and storage keys.
`GST_PERCENT` is read by the API and the web app build, `CURRENCIES` by the web app build (the API refuses USD anyway
while Stripe has no keys). `INR` and `0` sell in rupees without GST, for an individual who is not GST-registered;
`INR,USD` needs Stripe.
Files need S3-compatible storage outside this stack: Cloudflare R2 (no fees for serving files), Amazon S3 or Backblaze B2. Then:

```powershell
docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
```

Point the payment webhooks at `https://<API_DOMAIN>/api/v1/webhooks/razorpay` and `/stripe`.

## Database on Supabase

Pebblo uses Supabase only as Postgres: its own sign-in, tables and migrations, no Supabase Auth or client keys.

1. Create a project in **Mumbai (ap-south-1)** on the **Pro** plan for production (the free plan pauses after a week
   without activity). Choose a database password of letters and digits only.
2. Project → **Connect** → **Session pooler** (port 5432; it works over IPv4). Not the transaction pooler (6543):
   migrations and background jobs need a normal session.
3. Project Settings → Database → **SSL configuration**: download the certificate, save it as
   `deploy/certs/supabase-ca.crt`, and turn on **Enforce SSL**.
4. Set `DATABASE_URL` to the session pooler string with `?sslmode=verify-full&sslrootcert=/certs/supabase-ca.crt`. The API
   refuses to start with a remote database whose certificate is not checked.
5. Start as usual; `migrate` creates the tables.

Backups: Supabase Pro keeps daily backups. Pebblo's own backups (`BACKUPS=on`, below) add an encrypted copy in your R2
bucket; they contain only Pebblo's schemas (`public` and `drizzle`), never Supabase's own. Run `verify latest` once on
staging to confirm restores work through the pooler; if it cannot create the throwaway database there, restore into a
local Postgres 17 instead.

To use a database on this machine instead, leave `DATABASE_URL` empty, set `POSTGRES_PASSWORD`, and add
`--profile local-db` to every `docker compose` command.

## Admin console

`compose.yml` also builds [pebblo-console](https://github.com/mrtdofficial11/pebblo-console) (clone it next to this
repository, or set `ADMIN_DIR`), and Caddy serves it on `ADMIN_DOMAIN`. Put your email in `ADMIN_EMAILS`, turn on
two-factor sign-in for that account in the app (Settings → Security; the console refuses without it in production), then
open `https://<ADMIN_DOMAIN>`. Optionally lock it to your own IP addresses with `ADMIN_IPS`. Every change made there is in
its audit log.

## Releasing a new version

Pull both repositories (`git pull` in each), then run the same `up -d --build` command. Compose rebuilds both images, runs `migrate` again, then replaces the API and Caddy.
On shutdown the old API fails its readiness check for 5 seconds so Caddy stops sending it requests. Launch Checks still
running get 20 seconds to finish; one that is cut off is marked failed within about 3 minutes, and the scan is given back.

Migrations must work with the API version that is still running (add columns and tables first; remove them a release
later).

## More than one API server

Run more `api` containers, or the image on other machines, against the same Postgres and storage. Background jobs are
safe: each takes a lease, so it runs on one server at a time. Set `RUN_JOBS=false` on servers that should only answer
requests. Published-site pages are cached for 30 seconds on each server, so a publish can take that long to show
everywhere.

## Backups

With `BACKUPS=on`, the API backs up the database every `BACKUP_EVERY_HOURS` (24). Each backup is:
1. dumped with `pg_dump`;
2. encrypted with `BACKUP_ENCRYPTION_KEY` (AES-256-GCM);
3. uploaded to `BACKUP_S3_BUCKET` (or the files bucket) under `backups/db/`.

Seven daily, five weekly and twelve monthly backups are kept.

- **Keep the key somewhere else.** Store `BACKUP_ENCRYPTION_KEY` in a password manager. A backup cannot be restored without it,
  and someone holding only the bucket cannot read the backups.
- **Use a separate bucket** with object lock or versioning, and give its key only to this server. Then a leaked files key, or
  an attacker on the server, cannot quietly delete every backup.
- **Check restores regularly** (monthly). This restores the newest backup into a throwaway database on the same server, checks
  it, and drops it:

  ```powershell
  docker compose -f deploy/compose.yml --env-file deploy/.env run --rm api node dist/ops/backup-cli.js verify latest
  ```

- **Other commands:** `backup` (take one now), `list`, and `restore <key|latest> --yes` to replace the database.
- **Restoring for real:**
  1. Stop the API: `docker compose ... stop api`.
  2. Run `restore latest --yes`.
  3. Run `migrate` if the backup is older than the running release, then start the API.

  Restores need PostgreSQL 17 or newer, the version of the tools in the image.
- **Files:** R2 and S3 keep them for you. Turn on versioning to also undo deletions.
- **Caddy:** the `caddy_data` volume holds certificates. Losing it only means they are issued again.

## Monitoring and alerts

Four layers, from least to most setup:

1. **Outside checks** (do these first; they catch the whole machine going down):
   - **Uptime:** point an uptime monitor (UptimeRobot, Better Stack, or similar) at `https://<API_DOMAIN>/health/ready` and
     `https://<APP_DOMAIN>/`.
   - **Heartbeat:** create a heartbeat check (Healthchecks.io, Better Stack or Cronitor) that expects a ping every minute,
     and set `HEARTBEAT_URL`. The API pings it after each round of checks, so you hear when background jobs stop entirely.
2. **The API's own alerts.** Set `ALERT_WEBHOOK_URL` (a Slack or Discord incoming webhook) and/or `ALERT_EMAILS`. Every
   minute one server checks for:
   - database backups that failed, or none for twice the backup interval;
   - a background job failing 3 times in a row, or not finishing well for 3 times its interval;
   - billing or alert emails given up after 5 tries, or waiting over 30 minutes;
   - Launch Checks stuck running;
   - file storage not answering.

   You are told when a problem starts, every `ALERT_REPEAT_HOURS` (6) while it lasts, and when it is fixed.
3. **The public status page** at `https://<APP_DOMAIN>/status` shows the API's own minute-by-minute checks and
   90 days of uptime. Set `STAFF_EMAILS` so your team can post incidents from `/app/status`. It is served by the same
   servers, so when everything is down it is down too: the outside uptime monitor above is what tells you, and most
   such services also host a simple status page you can link to as a fallback.
4. **Prometheus** (`--profile monitoring`). It keeps 30 days of metrics and evaluates `prometheus/alerts.yml`:
   - API down;
   - over 5% server errors;
   - slow responses;
   - a blocked event loop;
   - overdue backups;
   - failing jobs;
   - emails given up;
   - high memory use.

   Its page is only on the server (`ssh -L 9090:localhost:9090 <server>`). To get its alerts by email or chat, add
   Alertmanager, or point Grafana Cloud's agent at the API instead. `promtool test rules alerts.test.yml` checks the rules;
   CI runs it.

The metrics are at `GET /internal/metrics` (Prometheus format). Caddy never forwards `/internal/*`, so they are readable only
on the private network, or from anywhere with `Authorization: Bearer <METRICS_TOKEN>`. **Set `METRICS_TOKEN` if the API's
port is reachable directly** (for example `docker run -p 4000:4000`): Docker's published ports make outside requests look
like they come from the private network.

**What is measured:**
- API request time and status, by route pattern (never real paths, so no IDs or emails);
- published-site requests;
- background job runs, last success and failures in a row;
- emails waiting or given up;
- running Launch Checks;
- the last good backup;
- live sites and workspaces by plan;
- errors reported;
- Node.js memory, CPU and event-loop lag.

## Error tracking

Set `SENTRY_DSN` (the API) and `VITE_SENTRY_DSN` (the web app) to a Sentry project's DSN, or to GlitchTip or Bugsink, which
speak the same protocol and can run on your own server. Set `RELEASE` to the version you deploy, so errors show which
release they came from.

**What gets reported:**
- the API's unexpected errors (500s), with the request ID that the user's error message shows;
- failed background jobs, and Launch Checks that crashed;
- errors that break a screen in the web app.

**What never leaves:** emails, names, cookies, auth and signature headers, request bodies, IP addresses, and tokens in URLs. Users
appear only as their ID. The web app loads the Sentry code only when a DSN is set, as a separate file after the page has
started.

## Checks

Each repository has `.github/workflows/ci.yml`, run on every push and pull request:

- pebblo-backend: types, tests, build, a check that every schema change has its migration, the API image, and the
  Prometheus config and alert rules;
- pebblo-frontend: types, unit tests, browser tests, the web image and the Caddyfile.

It needs no secrets.
