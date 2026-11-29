# Deploying the sandbox to Railway

This guide puts the whole stack on [Railway](https://railway.com): the issuer core, the sandbox
bank, the web app and one Postgres, all in Singapore. It is the same code as the Docker Compose
stack ([DEPLOY.md](DEPLOY.md)), on the **Base Sepolia** test network, but Railway supplies the
machine, the HTTPS certificates, the database and the backups, so there is no server to look after.

When you are done you will have three addresses:

| Address | What it is |
|---|---|
| `https://vanda-web-production.up.railway.app` | The web app: front page, guided demo (`/demo`), start page (`/start`), issuer console (`/console`), partner portal (`/partner`), flow tracker (`/flows/...`) |
| `https://vanda-issuer-production.up.railway.app` | The issuer API. Partners use `/v1`; the reference is at `/v1/docs` |
| `https://vanda-bank-production.up.railway.app` | The sandbox bank's API. Partners fund test accounts and send transfers here |

Railway gives every service a name of that shape for free. Your own three domains are optional and
come later, in [Your own three domains](#your-own-three-domains).

**Cost: about US$20 a month.** The Pro plan is $20 and includes $20 of usage, which this stack sits
inside: Railway bills the memory and CPU actually used, per second, and an idle sandbox uses little.
Pro is also what raises the custom-domain limit from 2 to 20, and three addresses need three.
The Hobby plan ($5, $5 of usage included) runs the same stack if you stay on the `up.railway.app`
names or use only two of your own.

> **First real run, 25 November 2026.** This guide was followed on a real account (Hobby plan) and is
> live at `https://vandacoin-demo.up.railway.app`. What that run taught is in **What the first run
> taught** at the end; read it before you start. The original note follows.
>
> **Status of this guide.** Nothing in it has been run against a real Railway account. It was
> written against Railway's documentation of November 2026, and the stack it deploys is the one that
> passes the full end-to-end test (226 checks) locally. Expect to be the first. Two things in
> particular to check on the first deploy are called out as **check this** below.

---

## How it fits together

```
                         Internet
                            │  HTTPS only, terminated by Railway's edge
        ┌───────────────────▼──────────────────────────────────────┐
        │ Railway project "vanda", region Singapore                │
        │                                                          │
        │   web      Caddy, static files            1 replica      │
        │   issuer   Node, port 4000                1 replica ──┐  │
        │   bank     Node, port 4100                1 replica ◄─┘  │
        │                        │  private network only           │
        │   postgres  one server, two schemas: issuer, bank        │
        └──────────────────────────────────────────────────────────┘
  Outside it: Base Sepolia through your RPC provider, the OFAC list from treasury.gov
```

Three differences from the Compose stack worth knowing before you start:

- **No Caddy in front of the APIs.** Railway terminates HTTPS and routes each service's own domain
  to it. Caddy is still there for the web app, serving the built files on the port Railway hands it
  ([deploy/railway/Caddyfile](deploy/railway/Caddyfile)).
- **One Postgres, two schemas.** The issuer keeps its tables in the `issuer` schema and the bank in
  the `bank` schema, each created by the service at startup. Compose gives them a database and a
  login each; [Separate database logins](#separate-database-logins-optional) below is how to get
  that back.
- **Nothing is stored on disk.** No volume is attached, so the cached OFAC sanctions list is
  downloaded again after every deploy. Minting is refused until it has loaded (fail closed), which
  takes a few seconds.

---

## Before you start

- A Railway account on the **Pro** plan, if you want three domains of your own.
- **Node 22 or newer** and this repository on your computer, with `npm run setup` already run.
- The **Railway CLI**: `npm install -g @railway/cli`, then `railway login`.
- A free **RPC account** (Alchemy, QuickNode or similar) for Base Sepolia.
- A few test ETH from a Base Sepolia faucet, for the six signing keys.
- About 40 minutes.

Three things only you can do, because they need accounts or a person:

- **Open the Railway account** and pick the plan.
- **Open the RPC account** and get test ETH from a faucet.
- **Choose the officer and admin passwords.**

---

## 1. The project

```bash
railway login
railway init                  # names the project; or: railway link, to use one you already made
```

Then create the four services. Either declare them from
[.railway/railway.ts](.railway/railway.ts), which holds every setting except the secrets:

```bash
npm install railway            # the one dependency this file needs
railway config plan            # read this: it says exactly what it will create
railway config apply
```

…or make them by hand in the dashboard: a Postgres (**+ New → Database → Postgres**) and three
services named exactly `issuer`, `bank` and `web`, all in the **Singapore** region, each with
**Replicas: 1** and the variables listed in `.railway/railway.ts`. The names matter, because the
services refer to each other by name.

`railway config apply` is the only command that reads `.railway/railway.ts`; Railway does not look
at it when you push. Re-run it whenever you change that file.

## 2. The contract on Base Sepolia

Six signing keys, each with its own job on the contract, and the contract itself:

```bash
npm run keys:new -- --file .env.railway        # the hosted copy's own six keys (never the laptop's)
# put the RPC address in .env.railway (RPC_URL=), send faucet ETH to the admin address (npm run keys:show -- --file .env.railway)
npm run keys:spread -- --env-file .env.railway # shares it out to the other five
npm run deploy:testnet -- --env-file .env.railway   # writes contracts/deployments/84532.json
git add contracts/deployments/84532.json && git commit -m "Deploy to Base Sepolia"
```

That file has to be committed: the issuer's image copies it in at build time, and a build from
GitHub only sees what is in the repository.

## 3. The officer logins

Nothing to do: `npm run railway:vars` (next step) writes `STAFF_USERS` into `.env.railway` the first
time, with the three standard logins (`treasury` Tan Wei Ming, `compliance` Lim Hui Min, `admin` Ong
Jun Jie) and a random 20-character password each, together with `PRESENTER_CODE`, `BANK_API_KEY`,
`BANK_WEBHOOK_SECRET` and `TRACKING_SECRET`. Every environment's file has the same layout
(scripts/env-secrets.mjs). To use your own logins, edit `STAFF_USERS` there before uploading.

## 4. The secrets

```bash
npm run railway:vars -- --dry-run    # what it would write, and where
npm run railway:vars
```

This reads `.env.railway`, makes whatever logins and secrets it lacks (and keeps them there, so your
laptop always holds a copy of what Railway has), and writes each value into Railway
through the CLI's standard input, so no secret appears in your shell history or in the process list.
Re-running keeps the generated ones. Nothing restarts until you deploy.

## 5. Deploy

If the services are connected to the GitHub repository, push the branch and Railway builds all
three. Otherwise push the code from your computer, bank first:

```bash
railway up --service bank
railway up --service issuer
railway up --service web
```

Each service builds its own Dockerfile, chosen by the `RAILWAY_DOCKERFILE_PATH` variable:
`deploy/Dockerfile.bank`, `deploy/Dockerfile.issuer`, `deploy/railway/Dockerfile.web`.

Then give each service a public address:

```bash
railway domain --service web
railway domain --service issuer
railway domain --service bank
```

> **Check this (1).** The web app's API addresses are baked into its bundle at build time, from the
> `VITE_ISSUER_URL` and `VITE_BANK_URL` variables, which hold references to the other services'
> domains. A service has no domain until you generate one, so **build `web` last**, after the two
> domains exist. If the browser ends up calling the wrong address, set the two variables to the
> literal URLs and build `web` again.

## 6. Check it

```bash
curl -s https://<issuer domain>/health   # {"ok":true,...,"sanctionsLoaded":true,...}
curl -s https://<bank domain>/health     # {"ok":true,...,"sumOfAllBalancesCents":0}
railway logs --service issuer
```

The issuer's `/health` is the one to watch: `sanctionsLoaded` has to be `true` before any customer
can be onboarded, and `database` should say `pg`, not `pglite`. Then open the web app, log in to
`/console` as the admin, and run one mint from `/partner`.

> **Check this (2).** The issuer talks to the bank over Railway's private network, at
> `http://bank.railway.internal:4100`. Those private names can resolve to IPv6 only, which is why
> both services are told to listen on `::` (`HOST=::`). If the issuer's log shows that it cannot
> reach the bank, that variable is the first thing to look at.

## 7. A partner to hand out

From the issuer console's Partners tab, or:

```bash
ISSUER_URL=https://<issuer domain> \
ADMIN_USERNAME=<admin username> ADMIN_PASSWORD=<admin password> \
npm run partner:create -- --name "Brightmoor Exports Pte. Ltd." --country SG
```

The API key and the partner's sandbox bank login are printed once.

---

## Your own three domains

Railway does **not** host DNS. You keep the domain where it is (Cloudflare, your registrar) and add
the records Railway shows you.

1. In the service's **Settings → Networking → Custom Domain**, add the name, for example
   `api.sandbox.example.com`. Railway shows a **CNAME and a TXT record**. Both are required.
2. Add them at your DNS provider exactly as shown. Certificates are issued automatically, usually
   within the hour.
3. Repeat for the other two services.
4. Point the app at the new names: set `PUBLIC_WEB_URL`, `PUBLIC_ISSUER_URL`, `PUBLIC_BANK_URL` and
   `CORS_ORIGINS` on `issuer`, `CORS_ORIGINS` on `bank`, and `VITE_ISSUER_URL` and `VITE_BANK_URL`
   on `web`, to the literal `https://…` addresses. Then build `web` again, because those two are
   baked in.

Two things that catch people out:

- **A bare domain** (`example.com`, no subdomain) only works where the DNS provider supports CNAME
  flattening or ALIAS records. Cloudflare does. Route 53, GoDaddy and Azure DNS do not, and the way
  round it is to move the domain's nameservers to Cloudflare.
- **On Cloudflare**, set SSL/TLS to **Full**, not Full (Strict), and leave the validation record
  unproxied (grey cloud, not orange).

Changing `TRACKING_SECRET` or the web domain breaks tracking links already handed out, so settle
the addresses before you invite partners.

## Separate database logins (optional)

The two services share one Postgres login, so each could read the other's schema. To split them,
open a shell on the database (`railway connect`, then pick the Postgres service) and run:

```sql
CREATE ROLE issuer_svc LOGIN PASSWORD '<a long random password>';
CREATE ROLE bank_svc   LOGIN PASSWORD '<a different one>';
GRANT ALL ON SCHEMA issuer TO issuer_svc;
GRANT ALL ON SCHEMA bank   TO bank_svc;
GRANT ALL ON ALL TABLES IN SCHEMA issuer TO issuer_svc;
GRANT ALL ON ALL TABLES IN SCHEMA bank   TO bank_svc;
```

Then set each service's `DATABASE_URL` to its own login, keeping the host, port and database name
from the one Railway generated.

## What to watch

- **One replica, always.** The issuer holds live event subscribers, rate-limit windows and the chain
  watcher in memory. A second replica would split the event stream and send every partner webhook
  twice. `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` keeps two copies from overlapping during a deploy
  for the same reason.
- **Live streams reconnect every 15 minutes.** Railway closes any HTTP request at 15 minutes, and
  the flow tracker's event stream is a long-lived one. The browser reconnects by itself and asks for
  everything it missed, so nothing is lost; a partner watching a long mint may see the tracker
  flicker.
- **Backups are the Postgres volume's**, taken daily, weekly and monthly by Railway. There is no
  point-in-time recovery. Download one before anything risky.
- **The sanctions list is re-downloaded after every deploy**, and minting is refused until it
  loads. Deploy when nobody is mid-demo.
- **Gas.** The six keys spend test ETH. The issuer console's Keys tab shows when one is low; top it up
  from a faucet.
- **Usage.** Railway's project usage page shows the running cost. If it climbs well past $20,
  something is restarting in a loop; check `railway logs`.
- **RPC plan.** The issuer reads every block (five a second on Base Sepolia) from the free public
  node in `PUBLIC_RPC_URL`, 200 blocks a request, and spends the RPC plan in `RPC_URL` only on
  transactions and the reads a flow or a console page makes. When the public node fails three polls
  in a row, the provider stands in for ten minutes (`chain watcher: ... reading from ...` in the
  logs). Idle, the issuer makes one provider call a minute.
- **Pausing.** `railway down --service web -y`, then `issuer`, then `bank` stops them; the database,
  variables and addresses stay. `railway redeploy --service bank -y`, then `issuer`, then `web`
  starts them again. The issuer then reads the blocks it missed in the background (about ten
  minutes per day stopped) and answers meanwhile; `/health` shows `chainWatch.caughtUp: true` when
  it is done. Wait for that before a demo: until then new coins are missing from the console's
  holder list.

## Rotating a secret

```bash
npm run railway:vars -- --rotate BANK_API_KEY
railway up --service bank && railway up --service issuer    # or redeploy both from the dashboard
```

- `BANK_API_KEY`, `BANK_WEBHOOK_SECRET`: safe to rotate; both services get the new value, so roll
  them together.
- `TRACKING_SECRET`: invalidates every tracking link already handed out.
- Officer passwords: edit `.staff-users.json` and run `npm run railway:vars` again.
- The six signing keys: a new key has no role on the contract. Follow the role-transfer steps in
  [DEPLOY-AWS.md](DEPLOY-AWS.md) ("Rotate secrets"), which apply here too.

## Rolling back

Railway keeps previous deployments. **Deployments → the one that worked → Redeploy.** Variables are
not part of a deployment, so if a variable caused the problem, change it back as well.

## If something is wrong

| What you see | Likely cause |
|---|---|
| Deploy fails with `No deployment found at …/84532.json` | `contracts/deployments/84532.json` is not committed (step 2) |
| `sanctionsLoaded: false` that stays false | the OFAC download is blocked or slow; check `railway logs --service issuer` |
| `database: pglite` in `/health` | `DATABASE_URL` is not set on that service |
| Issuer logs cannot reach the bank | `HOST` is not `::` on the bank, or the bank has no domain yet and is still building |
| The web app calls `localhost` | `web` was built before the issuer and bank had domains; rebuild it (check 1) |
| Browser console shows a CORS error | `CORS_ORIGINS` does not match the web app's address exactly, scheme included |
| `STAFF_USERS is required in hosted mode` | step 4 did not run, or it ran before the service existed |

## What the first run taught

From the run on 25 November 2026 (Hobby plan, CLI 5.75):

- **One region per service on Hobby.** A new service can carry a default US region beside the one you
  add, and the deploy then fails with "Your plan can only deploy to a single region". Set each service
  to Singapore only: `railway service scale --service <name> asia-southeast1-eqsg3a=1 iad=0`. Move the
  database the same way before anything is in it, then `railway service redeploy --service Postgres`.
- **Public addresses as plain values.** `https://${{ web.RAILWAY_PUBLIC_DOMAIN }}` came through empty
  after the domains were renamed, and the issuer refused to start ("PUBLIC_WEB_URL must be an http(s)
  URL"). Once the three domains are final, set `PUBLIC_WEB_URL`, `PUBLIC_ISSUER_URL`,
  `PUBLIC_BANK_URL` and `CORS_ORIGINS` (issuer), `CORS_ORIGINS` (bank) and `VITE_ISSUER_URL`,
  `VITE_BANK_URL` (web) to the literal `https://…` addresses, then redeploy and rebuild `web`.
- **Readable addresses.** `railway domain update <generated domain> --service web --domain vandacoin-demo`
  renames a Railway-provided address; the live copy uses `vandacoin-demo`, `vandacoin-demo-api` and
  `vandacoin-demo-bank`.
- **First start reads the chain.** The issuer reads the contract's history once before it answers
  (a few minutes on a free RPC plan) and saves its place, so later starts take seconds. A 502 from the
  issuer in those first minutes is that, not a fault.
- **Health checks.** `railway environment edit --service-config issuer deploy.healthcheckPath /health`
  (and for bank and web), so a deploy that does not answer never replaces one that does.
- **Without the IaC file.** The services were made with `railway add --service <name> --variables …`
  from the values in `.railway/railway.ts`, deployed from the laptop with `railway up --service <name>`.
- **Demo data:** `PRESENTER_CODE=<from .env.railway> npm run seed -- --issuer https://vandacoin-demo-api.up.railway.app`.

