/**
 * The whole stack on Railway, as code: one Postgres, the sandbox bank, the issuer core and the web
 * app. Applied with the Railway CLI, not on push:
 *
 *   npm install railway          # once, this file's only dependency
 *   railway login && railway link
 *   railway config plan          # what would change
 *   railway config apply         # make it so
 *
 * Secrets are NOT in this file. Every secret is `preserve()`, meaning "keep whatever is already set
 * in Railway", and is put there once by `npm run railway:vars` (scripts/railway/vars.mjs), which
 * reads .env.testnet and .staff-users.json and never puts a value on a command line.
 *
 * Shape, and why:
 *  - One Postgres serves both services. They do not share tables: the issuer keeps its tables in
 *    the `issuer` schema and the bank in the `bank` schema, each created by the service itself
 *    (services/*/src/db.ts, openPg). DEPLOY-RAILWAY.md has the SQL to give them separate logins
 *    as well, which the Docker Compose stack does by default.
 *  - One replica each, pinned to Singapore. The issuer keeps live event subscribers, rate-limit
 *    windows and the chain watcher in memory, so a second replica would split the event stream and
 *    double every webhook. Deployment overlap is 0 for the same reason.
 *  - The issuer reaches the bank over Railway's private network (bank.railway.internal), so the
 *    bank's API key never crosses the public internet. Both services listen on :: because those
 *    private names can resolve to IPv6 only, which a server bound to 0.0.0.0 would never answer.
 *  - Each service builds from its own Dockerfile, selected with RAILWAY_DOCKERFILE_PATH. The build
 *    context is the repository root, which is what those Dockerfiles expect.
 *
 * Status: written against Railway's Infrastructure-as-Code reference of November 2026 and never
 * applied to a real Railway account. Run `railway config plan` and read it before `apply`. Fields
 * the reference does not document (restart policy, build watch patterns) are set in the dashboard.
 */
import { defineRailway, github, postgres, preserve, project, service } from "railway/iac";

/** Singapore. The closest region to the partners this sandbox is shown to. */
const REGION = "asia-southeast1-eqsg3a";
const REPO = "zhifeng-heng/sgd-stablecoin-issuer";
const BRANCH = "main";

/** Shared by the two services, set once by scripts/railway/vars.mjs, never read back into this file. */
const sharedSecrets = () => ({
  BANK_API_KEY: preserve(),
  BANK_WEBHOOK_SECRET: preserve(),
});

export default defineRailway(() => {
  const db = postgres("postgres");

  /* ───────────── The sandbox reserve bank: holds test SGD, pays out, signs webhooks ───────────── */
  const bank = service("bank", {
    source: github(REPO, { branch: BRANCH }),
    healthcheck: "/health",
    healthcheckTimeout: 120,
    replicas: { [REGION]: 1 },
    env: {
      RAILWAY_DOCKERFILE_PATH: "deploy/Dockerfile.bank",
      RAILWAY_DEPLOYMENT_OVERLAP_SECONDS: "0",
      HOSTED: "1",
      // Private Railway hostnames can be IPv6-only; :: answers both families.
      HOST: "::",
      PORT: "4100",
      DATABASE_URL: db.env.DATABASE_URL,
      CORS_ORIGINS: "https://${{ web.RAILWAY_PUBLIC_DOMAIN }}",
      BANK_NAME: "Sandbox Reserve Bank",
      ...sharedSecrets(),
    },
  });

  /* ───────────── The issuer core: onboarding, mints, redemptions, chain, console API ───────────── */
  const issuer = service("issuer", {
    source: github(REPO, { branch: BRANCH }),
    healthcheck: "/health",
    // The OFAC list is downloaded at startup and minting is refused until it is loaded (fail closed),
    // so the first request can come a little later than on a warm start.
    healthcheckTimeout: 300,
    replicas: { [REGION]: 1 },
    env: {
      RAILWAY_DOCKERFILE_PATH: "deploy/Dockerfile.issuer",
      RAILWAY_DEPLOYMENT_OVERLAP_SECONDS: "0",
      HOSTED: "1",
      HOST: "::",
      PORT: "4000",
      DATABASE_URL: db.env.DATABASE_URL,

      // Addresses. Swap the generated domains for your own once they are attached (see
      // DEPLOY-RAILWAY.md, "Your own three domains").
      PUBLIC_WEB_URL: "https://${{ web.RAILWAY_PUBLIC_DOMAIN }}",
      PUBLIC_ISSUER_URL: "https://${{ RAILWAY_PUBLIC_DOMAIN }}",
      PUBLIC_BANK_URL: "https://${{ bank.RAILWAY_PUBLIC_DOMAIN }}",
      CORS_ORIGINS: "https://${{ web.RAILWAY_PUBLIC_DOMAIN }}",

      // Issuer to bank and back, over the private network only.
      BANK_URL: "http://${{ bank.RAILWAY_PRIVATE_DOMAIN }}:4100",
      ISSUER_WEBHOOK_URL: "http://${{ RAILWAY_PRIVATE_DOMAIN }}:4000/webhooks/bank",

      // Base Sepolia. RPC_URL holds a provider key, so it is a secret (vars.mjs).
      CHAIN_ID: "84532",
      PUBLIC_RPC_URL: "https://sepolia.base.org",

      // Anyone-can-approve mode is for a laptop, never for a hosted sandbox.
      DEMO_PRESENTER_MODE: "0",
      // Partner webhook URLs that resolve to private addresses stay refused (SSRF guard).
      ALLOW_PRIVATE_WEBHOOKS: "0",

      ...sharedSecrets(),
      TRACKING_SECRET: preserve(),
      STAFF_USERS: preserve(),
      // Optional: one code for whoever presents the demo (DEPLOY.md, "Presenting from the hosted copy").
      // Set it by hand in Railway when you want it; unset, the presenter kit is off.
      PRESENTER_CODE: preserve(),
      // A free RPC plan reads chain logs 10 blocks at a time; npm run railway:vars sets these from the keys file.
      // The watcher reads every block from PUBLIC_RPC_URL instead (200 at a time) and uses RPC_URL only when that fails.
      LOG_CHUNK_BLOCKS: preserve(),
      LOW_GAS_WEI: preserve(),
      RPC_URL: preserve(),
      ADMIN_PRIVATE_KEY: preserve(),
      MASTER_MINTER_PRIVATE_KEY: preserve(),
      MINTER_PRIVATE_KEY: preserve(),
      PAUSER_PRIVATE_KEY: preserve(),
      COMPLIANCE_PRIVATE_KEY: preserve(),
      ATTESTOR_PRIVATE_KEY: preserve(),
    },
  });

  /* ───────────── The web app: front page, guided demo, start page, issuer console, partner portal, tracker ───────────── */
  const web = service("web", {
    source: github(REPO, { branch: BRANCH }),
    healthcheck: "/",
    healthcheckTimeout: 120,
    replicas: { [REGION]: 1 },
    env: {
      RAILWAY_DOCKERFILE_PATH: "deploy/railway/Dockerfile.web",
      RAILWAY_DEPLOYMENT_OVERLAP_SECONDS: "0",
      PORT: "8080",
      // Baked into the bundle at build time; the Dockerfile declares each one with ARG.
      VITE_ISSUER_URL: "https://${{ issuer.RAILWAY_PUBLIC_DOMAIN }}",
      VITE_BANK_URL: "https://${{ bank.RAILWAY_PUBLIC_DOMAIN }}",
      VITE_PRESENTER_MODE: "0",
    },
  });

  return project("vanda", { resources: [db, bank, issuer, web] });
});
