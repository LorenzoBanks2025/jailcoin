# Vercel

The dashboard runs on Vercel. The API stays on Render, and the dashboard calls it across origins.

## What Vercel can and cannot run

| Part | Vercel | Why |
|---|---|---|
| `ui/` (the two pages) | **yes** | static files, no server needed |
| `api/server.mjs` (the API) | **no** | needs a writable disk that keeps its files, and a long-running process |
| `engine/daily.mjs`, `scrape`, `mint` jobs | **no** | each run takes minutes and starts child processes; a serverless function stops at 300 s |
| the daily timer in `ops/render/start.sh` | **no** | a serverless function has no timer; Vercel Cron calls a URL instead |
| `ledger.db`, the pepper, the wallet vault | **no** | a function can only write to `/tmp`, and `/tmp` is per instance and wiped |

So this is two services, not one: Vercel serves the pages, Render serves the API and keeps the
data. A full move to Vercel means a hosted database that answers without a local file, a job
queue for the scrape, and Cron for the daily run. That is a rewrite of `engine/db.mjs` and
`api/jobs.mjs`, not a setting.

## 1. The API on Render first

The dashboard is useless without it, so set Render up first ([RENDER.md](RENDER.md)). Note the URL,
for example `https://jailcoin.onrender.com`.

Add one more variable in the Render dashboard:

| Name | Value |
|---|---|
| `CORS_ORIGIN` | `https://<your-project>.vercel.app` |

Without it the browser blocks every call, because the page and the API are on different hosts.
One origin only: use the production URL Vercel gives you, and add a second deployment (a preview)
by changing the value, or keep previews read-only.

## 2. The dashboard on Vercel

1. **Add New → Project**, then import `LorenzoBanks2025/jailcoin`.
2. **Root Directory**: leave it at the repository root. `vercel.json` sets the build:
   `UI_BASE=/ npm run ui:build`, output `ui/dist`.
3. **Environment Variables**:

   | Name | Value | When |
   |---|---|---|
   | `VITE_API_BASE` | `https://jailcoin.onrender.com` | at build time; the pages bake it in |
   | `UI_BASE` | `/` | already set by the build command |

   `VITE_API_BASE` is read while the build runs. Change it only with a new deploy.
4. **Deploy**. The site answers at `https://<project>.vercel.app/`.
5. The admin page is `https://<project>.vercel.app/admin`. Only a wallet in `ADMIN_WALLETS` can
   sign in.

## 3. What changes on the pages

- The paths move: `/app/` becomes `/`, and `/app/admin` becomes `/admin`. The links inside the
  pages follow the build (`import.meta.env.BASE_URL`), so both hosts work from one source.
- The API links in the footer point at the Render host.
- The session token lives in the browser for 12 hours, so a deploy of either side does not sign
  you out.

## 4. Check after the first deploy

1. Open the site: supply, blocks and the network cards must fill with numbers. Empty cards mean
   `VITE_API_BASE` is wrong or `CORS_ORIGIN` does not match the host.
2. Open `/admin` and sign in with a wallet from `ADMIN_WALLETS`.
3. Press **Generate all wallets** only if Render already has its disk. A Vercel deploy never
   touches the vault: the file is on the Render disk.
