# Deploying the sandbox to the internet

> **On AWS?** [DEPLOY-AWS.md](DEPLOY-AWS.md) runs this same Docker Compose stack on one EC2 instance, set up by Terraform. It adds backups, alarms, secrets in Parameter Store and no SSH. This guide works with any provider.

This guide puts the whole sandbox on one small rented server, with real HTTPS, on the **Base Sepolia** public test network. When you are done you will have three addresses:

| Address (example) | What it is |
|---|---|
| `https://app.example.com` | The web app: front page, guided demo (`/demo`), issuer console (`/console`), partner portal (`/partner`), flow tracker (`/flows/...`) |
| `https://api.example.com` | The issuer API. Partners use `https://api.example.com/v1`; the reference is at `/v1/docs` |
| `https://bank.example.com` | The sandbox bank's API. Partners fund their test accounts and send transfers here |

Nothing here costs money except the server (about US$5-12 a month). Test ETH, the RPC provider's free tier and the certificates are free.

> **Status of this guide.** Every piece was run on a local machine: the containers (with a real Postgres), Caddy, the deploy script, and the full end-to-end test against a local stand-in chain with two confirmations per step. The app has also run on the real Base Sepolia network from a laptop (25 November 2026: faucet ETH, an Alchemy RPC, `npm run deploy:testnet`, demo data and live mints; see the README). What has **not** been done yet is this guide end to end on a rented server, with real HTTPS certificates. Expect to be the first.

You need two machines:

- **Your computer**, where this project is, with Node 22 or newer. You generate keys and deploy the contract from here.
- **The server**, which runs everything else.

---

## 1. Rent a small server

Any provider works. Pick:

- **Ubuntu 24.04 LTS**
- **2 vCPU, at least 2 GB RAM** (4 GB is more comfortable: the web app is built on the server), 25 GB disk
- A public **IPv4 address**

Examples: Hetzner Cloud CX22, a DigitalOcean "Basic" droplet, AWS Lightsail. During setup, add your SSH key so you can log in with `ssh root@<server-ip>`.

In the provider's firewall, allow incoming **22** (SSH), **80** (HTTP, needed for certificates) and **443** (HTTPS). Nothing else needs to be open: the database and the services are only reachable inside the server.

Log in and install Docker:

```bash
ssh root@<server-ip>
curl -fsSL https://get.docker.com | sh
docker compose version        # should print a version
```

## 2. Point three DNS names at the server

At whoever manages your domain (Cloudflare, Namecheap, GoDaddy, Route 53, ...), create three **A records**, each pointing at the server's IPv4 address:

| Name | Type | Value |
|---|---|---|
| `app` | A | `<server-ip>` |
| `api` | A | `<server-ip>` |
| `bank` | A | `<server-ip>` |

If you use Cloudflare, set the records to **DNS only** (grey cloud), not proxied, so the server can get its own certificates.

Check they work (it can take a few minutes):

```bash
nslookup app.example.com      # must answer with <server-ip>
nslookup api.example.com
nslookup bank.example.com
```

## 3. Get an RPC URL for Base Sepolia

The issuer talks to the chain through an RPC provider.

1. Sign up at [Alchemy](https://www.alchemy.com/) (or Infura, QuickNode, ...). The free tier is enough.
2. Create an app, choose **Base** and the **Base Sepolia** network.
3. Copy the **HTTPS** URL. It looks like `https://base-sepolia.g.alchemy.com/v2/AbCd...`. It contains your key: keep it private.

Browsers and partners use a separate, keyless public endpoint, `https://sepolia.base.org`, so your key never reaches a browser.

## 4. Make the six signing keys and fund them

On **your computer**, in the project folder:

```bash
npm run setup          # once: installs everything and compiles the contract
npm run keys:new
```

This writes six new private keys to `.env.testnet` (readable only by you, never committed) and prints six **addresses** with how much test ETH each needs, about 0.13 ETH in total. It never prints a key. Back the file up somewhere safe: whoever has it controls the token.

Get test ETH from a faucet. They change often; at the time of writing:

- Coinbase Developer Platform faucet (Base Sepolia)
- Alchemy faucet for Base Sepolia
- Superchain faucet

Faucets usually give 0.05-0.1 ETH per day to one address. The simplest way: fill one address (the **minter**, which needs the most) from a faucet, then send the others their share from a wallet such as MetaMask. Add Base Sepolia to MetaMask (chain id 84532, RPC `https://sepolia.base.org`), import the funded key only if you want to forward funds from it, and send.

You can check balances at `https://sepolia.basescan.org/address/<address>`.

## 5. Deploy the contract

Still on your computer, open `.env.testnet` and fill in `RPC_URL=` with the URL from step 3. Optionally add `ETHERSCAN_API_KEY=` (a free key from etherscan.io; one key covers Basescan) to publish the contract's source code on the explorer.

```bash
npm run deploy:testnet
```

It checks the RPC answers for chain 84532, shows each key's balance, deploys, sets the minter's allowance, and writes `contracts/deployments/84532.json`. That file tells the issuer where the contract is. If `ETHERSCAN_API_KEY` is set, it then verifies the source (retrying for a minute while the explorer catches up). Verification is optional; the deployment works without it.

At the end it prints the contract's explorer link.

## 6. Copy the project to the server

From your computer (replace the address):

```bash
rsync -av --exclude node_modules --exclude 'services/*/data' --exclude .demo-env.json \
  --exclude .env.testnet --exclude .testnet-secrets.json \
  ./ root@<server-ip>:/opt/vanda/
```

This copies the code and `contracts/deployments/84532.json`, but not your keys. The keys go into one file on the server in the next step.

## 7. Fill in the settings

On the server:

```bash
cd /opt/vanda/deploy
cp .env.example .env
chmod 600 .env
nano .env            # or any editor
```

Go through the file from top to bottom. Every value marked REQUIRED must be filled in.

- **`WEB_DOMAIN`, `ISSUER_DOMAIN`, `BANK_DOMAIN`**: the three names from step 2.
- **`ACME_EMAIL`**: your email, for certificate notices.
- **Secrets**: `POSTGRES_PASSWORD`, `ISSUER_DB_PASSWORD`, `BANK_DB_PASSWORD`, `BANK_API_KEY`, `BANK_WEBHOOK_SECRET`, `TRACKING_SECRET`. Each must be different. Make each one with:
  ```bash
  openssl rand -hex 32
  ```
- **`STAFF_USERS`**: the people who log in to the issuer console. Keep it on one line, in single quotes. Give each person a password of at least 12 characters. Roles:
  - `treasury` and `compliance` approve mints;
  - `treasury` also approves redemptions above S$10,000;
  - `admin` creates partners and uses the controls (freeze, pause, allowance).

  Above S$10,000 a mint needs two **different** people.
- **`RPC_URL`**: the private URL from step 3. **`PUBLIC_RPC_URL`**: leave it as `https://sepolia.base.org`.
- **The six `*_PRIVATE_KEY` lines**: copy them from `.env.testnet` on your computer. Take care: these are the keys.

Leave `ALLOW_PRIVATE_WEBHOOKS` off. It protects the server from partners pointing webhooks at its internal network.

## 8. Start it

```bash
cd /opt/vanda/deploy
docker compose up -d --build
```

The first start takes a few minutes: it builds three images, creates the databases, gets certificates, and downloads the OFAC sanctions list. Watch it:

```bash
docker compose ps                 # all four should be "running", issuer and bank "healthy"
docker compose logs -f issuer     # Ctrl+C to stop watching
```

Then check from your computer:

- `https://api.example.com/health` shows `"ok":true` and `"sanctionsLoaded":true`
- `https://api.example.com/v1/docs` shows the API reference
- `https://app.example.com/console` shows the login page

If the services refuse to start, the log says why in one sentence (for example a missing setting, or presenter mode switched on).

## 9. Create the first partner

A partner is a business that gets an API key and tests minting and redeeming. Only an admin can create one. From your computer:

```bash
ISSUER_URL=https://api.example.com ADMIN_USERNAME=admin ADMIN_PASSWORD='the admin password' \
  npm run partner:create -- --name "Example Payments Pte Ltd" --country SG
```

Add `--wallet 0x...` to register the partner's first wallet straight away. It prints, **once**:

- the API key (`vsk_test_...`);
- the partner's login for its account at the sandbox bank;
- its standing deposit number.

Send these to the partner over a secure channel, with the links to `/v1/docs` and `/partner`. The issuer stores only a hash of the API key, so a lost key cannot be shown again. Issue a new one instead (step 10).

## 10. Rotate secrets

Do this when someone leaves, a secret may have leaked, or on a schedule.

| What | How | What happens |
|---|---|---|
| A staff password | Change it in `STAFF_USERS`, then `docker compose up -d issuer` | New logins need the new password. Existing sessions run until they expire (12 hours). To end every session at once, run the command under this table. |
| Remove a staff user | Delete the entry from `STAFF_USERS`, then `docker compose up -d issuer` | Their sessions stop working at once. |
| A partner's API key | `POST /api/partners/<id>/api-keys` with an admin login (or the issuer console) | A new key is returned once; the old one stops working immediately. |
| `BANK_API_KEY`, `BANK_WEBHOOK_SECRET` | Change in `.env`, then `docker compose up -d bank issuer` | The two services must restart together. |
| `TRACKING_SECRET` | Change in `.env`, then `docker compose up -d issuer` | Every tracking link already handed out stops working. |
| Database passwords | `docker compose exec postgres psql -U postgres -c "ALTER ROLE issuer PASSWORD 'new'"` (same for `bank`), change `.env`, `docker compose up -d` | |
| The six signing keys | Not automated. | Each duty is a role on the contract. Moving it to a new key means on-chain `grantRole` / `revokeRole` calls from the admin key (and `configureMinter` for the minter). The simple path for a sandbox is a fresh contract: new keys, `npm run deploy:testnet`, fresh databases (step 12). |

Ending every staff session at once:

```bash
docker compose exec postgres psql -U postgres -d issuer \
  -c "UPDATE issuer.staff_sessions SET revoked_at = now() WHERE revoked_at IS NULL"
```

## 11. Keep the keys topped up with gas

Every mint, redemption, freeze or attestation is a real transaction, paid in test ETH by the key that sends it. The issuer console shows each key's balance and marks it **low** below 0.005 ETH (set `LOW_GAS_WEI` to change that). The minter and the attestor spend the most.

To top up, send test ETH from a faucet or a wallet to the address shown. Nothing needs restarting. If a key runs dry, the steps that need it wait and retry. A mint that has been approved stays approved, and continues once the key has gas again.

## 12. Everyday operations

```bash
docker compose logs -f issuer bank      # live logs
docker compose restart issuer           # restart one service
docker compose down                     # stop everything (data is kept)
docker compose up -d                    # start again

# Update to new code: copy it to the server (step 6), then
docker compose up -d --build

# Back up both databases
docker compose exec postgres pg_dump -U postgres -d issuer > issuer-$(date +%F).sql
docker compose exec postgres pg_dump -U postgres -d bank   > bank-$(date +%F).sql
```

**Starting over.** The issuer's books are tied to one contract on one chain, and to the bank's books. If you deploy a new contract, start both databases fresh too:

```bash
docker compose down -v          # deletes the databases and certificates
docker compose up -d --build
```

## 13. If something goes wrong

| Symptom | Likely cause |
|---|---|
| Browser says the certificate is invalid; Caddy logs mention "challenge" | The DNS names do not point at this server yet, or port 80 is blocked by the provider's firewall. |
| `sanctionsLoaded` stays false | The server cannot reach treasury.gov. Onboarding and minting are refused until it can (fail closed). The issuer keeps retrying. |
| Issuer log: `chain watcher: ... refused a log range` | Normal. It halves the range by itself. The watcher reads blocks from `PUBLIC_RPC_URL` (200 at a time), and from `RPC_URL` only when that fails; set `LOG_CHUNK_BLOCKS=10` for a free RPC plan. |
| Issuer log: `... Too Many Requests` | The RPC plan's rate limit. Steps retry with backoff. A higher `CHAIN_POLL_MS` (for example 4000) makes fewer calls. |
| Issuer refuses: `This database holds the books for contract ...` | The deployment record changed but the databases did not. See "Starting over". |
| Issuer refuses: `... is a Hardhat dev key` | One of the keys in `.env` is a public development key. Use the keys from `npm run keys:new`. |
| The web app loads but API calls fail with CORS errors | `WEB_DOMAIN` in `.env` must match the address in the browser exactly. |
| A key shows as low | Step 11. |

## 14. Presenting from the hosted copy (optional)

The **guided demo** (`/demo`) needs nothing: anyone who opens it can run the whole story, with no login and no code. Each run gets its own key, kept in that browser, which reaches only the partners that run onboarded: it approves their payments as each officer in turn (recorded as "Treasury officer (guided demo)"), freezes their wallets, and sees the issuer's totals plus only its own partners. It cannot touch anyone else's partner, payment or wallet, and it cannot pause the coin. New runs are limited to 6 a minute per address (`RATE_LIMIT_STORIES_PER_IP_PER_MINUTE`), since each one spends a little of the issuer's test ETH.

For the **issuer console and the partner portal**, whoever presents can hold one code instead of every staff password and the demo partner's key. It is off until you set it.

1. **Set the code.** On the server, in `deploy/.env`:
   ```bash
   PRESENTER_CODE=<paste the output of: openssl rand -hex 24>
   ```
   then `docker compose up -d issuer`. The issuer's log says `presenter kit ON`. (Railway: set `PRESENTER_CODE` on the issuer service. AWS: add a SecureString parameter named `PRESENTER_CODE` beside the others and run `vanda-up`.)
2. **Load the demo partner**, once, from your computer:
   ```bash
   PRESENTER_CODE=<the code> npm run seed -- --issuer https://api.example.com
   ```
   It creates Tidewell Payments Pte. Ltd. through the same APIs a partner uses, runs four real flows on the chain (one is left waiting for two officers) and saves the partner's credentials in the issuer, sealed with the code. It needs no password and no key. Running it again does nothing while that partner still works.
3. **Unlock your browser.** Open `https://app.example.com/#presenter=<the code>` once, or press **Presenting? Use the presenter code** on any sign-in page and paste it. The part after `#` is never sent to a server. That browser now has:
   - automatic sign-in: the issuer console opens as the treasury officer, a tab that needs another role switches to it, and the partner portal opens as the demo partner. Signing out stops that in the tab until the next sign-in;
   - **Switch to …** on an approval that needs another officer;
   - **Side by side** in the top bar, which opens the partner's screen and the issuer's as two windows, each signed in. Allow pop-ups for the site the first time.

   **Turn off** on a sign-in page makes the browser forget the code.

What the code is, so you can decide who gets it:

- It signs in as **any** staff user, admin included, and reads the demo partner's API key, sandbox bank login and test wallet key. Treat it like all the staff passwords together: long, random, given only to presenters, changed when someone who had it leaves.
- Signing in with it opens an ordinary staff session, so every approval still carries the officer's name and sessions expire and sign out as usual.
- The issuer keeps it only in its environment. Wrong codes are counted per address like wrong passwords (20 a minute, then that address waits).
- To change it: set a new `PRESENTER_CODE`, restart the issuer, and load the demo partner again (the saved one was sealed with the old code). To switch it off: empty it and restart.

