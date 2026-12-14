# Public demo mode

`DEMO_MODE=true` turns OverClaw into a read-only showcase of a fictional company, **Harbor Supply Co.**
It is meant for a public URL (for example a sales page or a portfolio demo). It never reads a real Brain.

## What it does

- Seeds a throwaway `brain.db` in the OS temp folder on every start (`demo/harborSeed.js`): SOPs, goals,
  decisions, projects, a task board, five sample agents with hourly heartbeats, activity and one open alert.
  Everything is invented; email addresses use the reserved `.example` domain.
- Visitors browse as a built-in read-only viewer, so there is no login.
- A route allowlist (`lib/demoMode.js`) lets through only GET and HEAD requests for the pages and read APIs that are
  safe to show. All writes, `/login` and `/auth` POSTs, `/mcp`, `/api/agent/*` and every route that runs commands
  or probes the host (`/config`, `/api/security/*`, `/api/network/detect`, `/debug*`, `/status`, `/logs`) return 403 or 404.
- A "Demo data" banner shows on every page. The default Matrix theme is used.
- New check-ins and activity are added while the server runs, so the swarm looks alive.
- Startup ignores any real `config/instance.json`, `BRAIN_DB_PATH`, `VAULT_PATH`, OpenClaw token, admin or viewer
  credentials. A random API key is set so the agent routes can never be opened.

## Run it locally

```bash
npm ci
DEMO_MODE=true PORT=8390 node index.js   # http://127.0.0.1:8390
npm test
```

## Deploy on Vercel

`api/index.js` is a serverless entry that exports the Express app with demo mode forced on, and `vercel.json`
routes every path to it. Each cold start builds a fresh sample database in `/tmp`, so nothing a visitor does persists.

Project settings (Settings > General and Git):

| Setting | Value |
|---|---|
| Git repository | jhurff/overclaw |
| Production branch | `main` (the same branch H2FClanker2 deploys, so both platforms always run the latest app) |
| Root directory | repository root (leave blank) |
| Framework preset | Other (an auto-detected Express preset is fine; `vercel.json` decides) |
| Build command | leave empty (there is no build step) |
| Output directory | leave default |
| Install command | `npm ci --omit=dev` (set by `vercel.json`) |
| Node.js version | 22.x |
| Environment variables | none |
| Deployment protection | off for Production, so the demo is public |

The Vercel build and the H2FClanker2 deploy both follow `main`. Demo mode is never on by default: only `api/index.js` (the Vercel entry, never used by `node index.js` on H2FClanker2) sets `DEMO_MODE=true`.

Then add the domain under Domains and create the CNAME Vercel shows. Do not add secrets to this project.

The bundle can be checked without an account: `npx vercel build` in a copy of the repo (with a stub `.vercel/project.json`)
produces `.vercel/output/functions/api/index.func`, which starts and serves on a read-only filesystem.

Never set `DEMO_MODE=true` on an instance that holds real data.
