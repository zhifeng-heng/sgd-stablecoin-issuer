# Vanda Mint Control

A working prototype of a Singapore-dollar stablecoin issuer, built so that potential partners can test issuance and redemption themselves through an API and watch every step happen live.

Working name of the coin: **Vanda** (`VSGD`), after Vanda Miss Joaquim, Singapore's national orchid.

![The front page: a coin struck from light, cash arriving and coins leaving one for one](docs/screens/landing-1440.png)

![The guided demo, waiting for the second officer: the cash is in, and not one new coin exists](docs/screens/demo-approve-1440.png)

## What it does

A partner, meaning a business that is the issuer's customer, gets an API key. With it, the partner can:

1. **Register a wallet.** The address is screened against the US Treasury sanctions list.
2. **Ask to mint.** The API returns payment instructions and a live tracking link.
3. **Pay by bank transfer.** This goes to its own deposit number at the sandbox bank, quoting a reference.
4. **Watch the tracker:**
   - the money arrives;
   - checks run;
   - approval: automatic up to S$1,000, officers above that;
   - proof of cash goes on-chain;
   - coins are created in the partner's wallet.
5. **Redeem.** The partner signs a permit in its own wallet, and the tracker shows the rest:
   - the coins are collected and held;
   - a treasury officer approves above S$10,000;
   - the coins are destroyed;
   - the cash is paid back to the partner's bank account.
6. **Get signed webhooks** at each milestone, and see its own request log.

Officers approve in the issuer console with their own logins, including from a phone. Admins create partners and hold the emergency controls.

## Run it on your laptop

Needs Node 22 or newer. Nothing else.

```bash
npm run setup   # once: installs the packages and compiles the contract
npm run demo    # starts everything and prints the officer logins
```

Then open:

| Page | Address | For |
|---|---|---|
| Front page | http://localhost:5173/ | Everyone. What this is, and the doors into it |
| Guided demo | http://localhost:5173/demo | Pitches and first looks. The whole story, one press at a time: onboard, pay in, approve, mint, cash out, then try to cheat. No login needed locally |
| Start here | http://localhost:5173/start | Invited partners. The three steps to try it, in plain words |
| Issuer console | http://localhost:5173/console | The issuer's back office: the books live (cash against coins, the issuance line, blocks, the ledger), the approval queue, partners, emergency controls and gas levels. The overview needs no login locally |
| Partner portal | http://localhost:5173/partner | Partners, with their API key: "Try it" buttons for anyone, and for their engineers a quickstart with their own values, webhooks and the request log |
| Flow tracker | http://localhost:5173/flows/… | One mint or redemption, live. The link comes back from the API |
| API reference | http://localhost:4000/v1/docs | Every endpoint, with examples |

Create a partner from the issuer console's Partners tab, or:

```bash
npm run partner:create -- --name "Brightmoor Exports Pte. Ltd." --country SG
```

The API key and the partner's sandbox bank login are printed once.

| Command | What it does |
|---|---|
| `npm test` | Contract tests (25) |
| `npm run e2e` | End-to-end checks against the running stack: 225 locally |
| `npm run reset` | Empties the running demo and starts it from zero, without stopping it: every partner, payment and coin goes, logins stay. Add `-- --demo-data` to load demo data straight after. The **Reset data** button in the web app's top bar does the same, and asks which you want |
| `npm run seed` | Loads demo data into the running demo: a demo partner, Tidewell Payments Pte. Ltd., with a screened wallet and four real flows (S$1,000 issued by policy, S$5,000 issued by the treasury officer, S$500 redeemed, S$50,000 paid and waiting for two officers). The partner portal's one-click sign-in does the same and signs you in. With `-- --issuer <url>` and `PRESENTER_CODE` set, it loads a hosted copy instead (DEPLOY.md, step 14) |
| `npm run demo:testnet` | The same app on your laptop, but on the real Base Sepolia chain with a hosted copy's settings (staff logins, the presenter code typed once), as the deployed copy runs. Needs the three steps below it first. `DEMO_CHAIN=testnet npm run demo` is the same; `DEMO_CHAIN=local`, or no `DEMO_CHAIN`, is the local chain. Its books and logins are kept between runs and apart from the local demo's |
| `npm run keys:new` | Makes six fresh signing keys for Base Sepolia and prints the addresses to fund |
| `npm run keys:spread` | Shares test ETH from whichever key has it to the other five, so a faucet only has to fill one address |
| `npm run deploy:testnet` | Deploys the contract to Base Sepolia, and publishes its source on the explorer if an API key is set |

### On the real Base Sepolia chain, still on your laptop

The deployed copy runs on Base Sepolia, a public test chain where every transaction shows on [sepolia.basescan.org](https://sepolia.basescan.org). To rehearse exactly that before deploying, run the app here against the same chain with the same settings:

1. `npm run keys:new`: six signing keys in `.env.testnet` (secret, gitignored). It prints their addresses.
2. Put an RPC address in `.env.testnet` (`RPC_URL=`, from a free provider account such as Alchemy, Base Sepolia network). It contains a key: never share it.
3. Send test ETH from a faucet to **one** of the six addresses, then `npm run keys:spread` shares it out. 0.001 ETH is plenty: deploying costs about 0.000013 ETH and a mint about 0.000003 ETH (Base Sepolia, November 2026).
4. `npm run deploy:testnet`, then `npm run demo:testnet`, then `npm run seed` once for the demo data.

What is different from the local chain: each step waits for two confirmations of two-second blocks (measured on Base Sepolia: coins reach the partner's wallet about 4 s after the officer approves), there is no Reset button (a public chain cannot be emptied; a new contract from `npm run deploy:testnet` gets new, empty books), and it signs in like a hosted copy: open the `/#presenter=...` link the terminal prints once for one-click sign-in. The books, logins and presenter code are kept between runs (`.testnet-secrets.json`, gitignored). `npm run demo` goes back to the local chain, whose books are separate.

One contract, one issuer: when the server goes live, give it its own keys and contract (DEPLOY.md), or stop the laptop copy first. Two issuers sending from the same keys would trip over each other.

## Put it on the internet

[DEPLOY-RAILWAY.md](DEPLOY-RAILWAY.md) does it on Railway: four managed services in Singapore, about US$20 a month, no server to look after.

[DEPLOY-AWS.md](DEPLOY-AWS.md) does the same on AWS with Terraform: one EC2 instance, backups, alarms, no SSH.

[DEPLOY.md](DEPLOY.md) is a step-by-step guide for someone who has not deployed anything before:
- a small server;
- three web addresses;
- a free blockchain connection (RPC) account;
- test ETH from faucets;
- `docker compose up -d`.

Three things only you can do, because they need accounts or a person:
- **Rent the server and set up the three web addresses.**
- **Open a free RPC account** (Alchemy, QuickNode or similar).
- **Fund the six signing keys with test ETH from faucets.** Faucets require a person. The keys need topping up from time to time; the issuer console shows when they run low.

## Running a partner trial

Two written guides go with this build:
- [Vanda sandbox quick start](https://claude.ai/artifact/4pUxmMxt6JduXnyTK8uoST): for customers. Send it with the invitation.
- [How Vanda Mint Control works](https://claude.ai/artifact/9QUfarZ27P7U6NMfdxiwkV): for your team. It includes a 30-second explanation, a step-by-step trial playbook and a pre-session checklist.

In short:
1. **You invite.** An admin creates the partner in the issuer console and presses *Copy invitation*. That gives a ready-to-send email with the links, API key, test bank login and three steps.
2. **They try it alone.** The partner opens the start page, pastes the key into the partner portal, and presses the five *Try it* buttons. Up to S$1,000 completes in seconds with nobody from your side.
3. **You approve live.** For larger amounts, agree a time. Your officers approve from the issuer console (phones work) while the partner watches their tracker move.
4. **You end it.** Rotate the partner's key in the issuer console when the trial is over. The old key stops working at once.

Until the sandbox is hosted, run a guided session on your laptop instead: `npm run demo`, then the same steps on screen.

## A five-minute partner demo

1. In the issuer console, create a partner and press *Copy invitation*.
2. On the partner portal's *Try it* tab, register a wallet and ask for S$50,000 of coins.
3. Open the tracking link on the projector. It waits for funds, showing the deposit details.
4. The partner sends the transfer. The cash arrives, the checks pass, and the line stops at *Officers approve*, with a timer running.
5. Approve from two phones, one per officer. The tracker moves on: proof of cash, then the coins are created, then delivered.
6. Switch the tracker to the technical view. It shows the partner's original API call, every message between the systems in order, and the webhooks sent back.
7. Redeem S$20,000. The coins are held, treasury approves, the coins are destroyed, and the cash lands in the partner's bank account.

For a pitch without partners, the guided demo tells the same story one press at a time, and plays every officer for you.

## What is real and what is a sandbox

Every step is executed by running software. There are no mocks, canned responses, scripted animations or artificial delays. The pages animate only from events the backend emits after a step has actually completed.

| Part | Status |
|---|---|
| Token contract | Real. Solidity on OpenZeppelin v5, deployed and executed on an EVM chain |
| Transactions and blocks | Real. Signed, broadcast and mined |
| Blockchain network | **Local** on a laptop. Base Sepolia, a public test network, once deployed with funded keys |
| Bank | **Sandbox.** Our own bank service with its own database, API and signed notices. Test money only |
| Sanctions screening | Real data from the US Treasury list. If the list cannot be loaded, onboarding and minting are refused |
| Identity verification | **Not included.** No document or company checks |
| Ledger and reconciliation | Real. Double-entry in Postgres, compared with the bank and the chain after every change |
| Approvals | Real logins, one per officer. Two different people are required above S$10,000 |
| Partner API, webhooks, request log | Real. API keys are stored hashed; webhooks are signed |
| Signing keys | **Plain keys** in the service's settings. Not hardware security modules or multi-party custody |
| Partner wallets | Real. Keys stay with the partner; the issuer never holds them |

## How it is built

```
web/               React + Vite + Framer Motion + viem. Front page, guided demo, issuer console, partner portal, flow tracker.
services/issuer/   Fastify + Postgres + viem. Partner API (/v1), staff API (/api), screening, ledger,
                   approvals, minting, redemption, reconciliation, webhooks, live event streams.
services/bank/     Sandbox reserve bank: accounts, virtual accounts, transfers, signed notices.
contracts/         FiatStablecoin.sol, tests, deploy script.
shared/            types.ts and api-v1.ts: the contract that all three sides build against.
deploy/            Dockerfiles, docker-compose, Caddy (automatic HTTPS), Postgres setup.
scripts/           demo (local chain or Base Sepolia), e2e, keys, testnet deploy, partner creation.
config/token.json  Coin name, symbol and issuer name.
```

The contract separates six duties across six keys:
- admin;
- master minter, which sets the minter's limit;
- minter, capped by that limit;
- pauser;
- compliance, which freezes wallets;
- attestor, which posts the proof of cash.

The contract refuses to create coins beyond the last proof of cash, or when that proof is more than 24 hours old.

## Decisions made for you, to revise

| # | Decision | Why | To change |
|---|---|---|---|
| 1 | Name **Vanda**, ticker **VSGD** | National orchid; a hybrid, as the coin is. No trademark search done | `config/token.json` |
| 2 | **Base Sepolia** as the public test chain | Ethereum-compatible, so no code changes; XSGD is live on Base mainnet; fast blocks; good explorer | `CHAIN_ID`, `RPC_URL` and keys in `deploy/.env` |
| 3 | Partner = the business customer itself (Circle Mint model) | Simplest model that matches how institutional issuance works | Partners onboarding their own end users would be a later phase |
| 4 | Partners are created by an admin; no self sign-up | Every mint and burn costs the issuer test gas, so access is by invitation | Issuer console, Partners tab |
| 5 | Approval policy: automatic up to S$1,000; one officer up to S$10,000; two above | Partners can test small amounts when no officer is online; large ones always need people | `AUTO_APPROVE_MAX_CENTS`, `DUAL_APPROVAL_THRESHOLD_CENTS` |
| 6 | Redemptions above S$10,000 need a treasury officer; the coins are held while waiting | Cash leaving the trust account deserves a person. Holding the coins first stops the partner's signature expiring in the meantime | `REDEMPTION_APPROVAL_THRESHOLD_CENTS` |
| 7 | Sandbox caps: S$1,000,000 outstanding and 50 flows a day per partner; S$1,000,000 a day of test money per bank account | Stops one partner draining the test gas | `SANDBOX_*` settings |
| 8 | Partners bring their own wallets | If the issuer held partner keys, the signatures would prove nothing | — |
| 9 | Light theme, green and blue | You asked for something more professional, in the spirit of Grab. It does not copy Grab's logo, exact green or typeface, which could suggest a link that does not exist | CSS tokens in `web/src/styles.css` |
| 10 | Coin in green, cash in blue | Green and amber look alike to many colour-blind viewers; green and blue do not. Every status also carries an icon and a word | Same file |
| 11 | Plus Jakarta Sans | Professional, and commissioned for Jakarta's city branding, a Southeast Asian touch. Open font licence | Same file |
| 12 | Hosting with Docker on one small server, Caddy for HTTPS | Works with any provider; cheapest way to run four services | [DEPLOY.md](DEPLOY.md) |
| 13 | Proof of cash posted by a key the issuer holds | Fine for a demo | Production: an independent party (the accountant or an oracle network) must post it |
| 14 | Own lean contract on OpenZeppelin, not upgradeable | Small and readable; every rule visible | Production: fork Circle's FiatToken behind a proxy, and have it audited |
| 15 | Code marked `UNLICENSED`; no git repository | Conservative default | Your call |

### Other names considered

| Name | Ticker | Idea |
|---|---|---|
| **Vanda** | VSGD | The national flower. Used in this build |
| Maju | SGDM | Malay for "advance", from *Majulah Singapura* |
| Equa | EQSG | Equator plus equal: Singapore at 1°N, and one for one |
| Sinar | SGDS | Malay for "ray of light" |
| Singa Nova | SGNV | The lion of the Lion City, and a new star |
| Red Dot | RDOT | The "little red dot" |

## Licences

- **Code dependencies.** All runtime dependencies of the services and the web app are MIT, Apache-2.0, BSD or ISC.
- **Fonts.** Plus Jakarta Sans and JetBrains Mono, both under the SIL Open Font License, bundled with the app.
- **Container images** (Node, Postgres, Caddy) are permissive. Their Alpine Linux base includes BusyBox (GPL-2.0), as most Linux images do.
- **Hardhat**, a development tool only, pulls in two MPL-2.0 packages. The Solidity compiler is GPL-3.0; it is a build tool and is not linked into anything.
- **Deliberately avoided:** Safe contracts (LGPL), GSAP, ERC-3643 (GPL), Fireblocks ERC-20F (AGPL), `hardhat-toolbox` (pulls in an LGPL package).

## Known limits

- **Base Sepolia from a laptop only.** The app has run on the real Base Sepolia from a laptop (`npm run demo:testnet`: faucet ETH, an Alchemy RPC, a deployed contract, real mints). Not yet from a server on the internet: real HTTPS certificates and explorer source publishing have not been exercised.
- **The six signing keys sit in the server's settings file.** Anyone with access to the server can read them. Fine for a test network, never for real money.
- **Webhook signing secrets are stored as plain text.** They have to be, to sign each message.
- **Single server only.** Rate limiting is per server process, so it would not hold across several servers.
- **No chain reorganisation handling.** Steps count after 1 confirmation locally and 2 on a public chain.
- **Changing an officer's password does not log out their existing sessions.** DEPLOY.md shows how to end all sessions.
- **The sandbox bank's account opening and test-money endpoints are not rate-limited.** Only the daily cap per account applies.
- **No identity verification.** Name screening is a fuzzy match and can flag common names.
- **A partner whose name matches the sanctions list** is stored as blocked rather than refused outright.

## Background

The research behind this build is in [reports/](reports/). Its conclusion is that the software is the easy part. A real issuer also needs an MAS licence, reserve banks with trust accounts, monthly independent attestation, a standing compliance team, and above all a distribution channel.
