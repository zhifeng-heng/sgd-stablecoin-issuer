import { useState } from "react";
import { DocsLink } from "../../components/DocsLink";
import type { Partner, PublicConfig } from "../../../../shared/api-v1";
import { ISSUER_URL, publicApi } from "../../api";
import { mask, sgd } from "../../format";
import { Icon } from "../../components/Glyphs";
import { CodeBlock } from "../../components/ui";

interface Values {
  issuer: string;
  key: string;
  wallet: string | null;
  accountId: string;
  bankBase: string;
  amountCents: number;
}

/** The whole issuance by curl, with this partner's own values. Runs as pasted in bash or zsh. */
export function shellQuickstart(v: Values): string {
  return `# Needs curl, jq and uuidgen. Paste into a bash or zsh terminal.
export VANDA_API=${v.issuer}
export VANDA_API_KEY=${v.key}
export WALLET=${v.wallet ?? "0xYourWalletAddress   # a wallet you control"}

# 1. Register the wallet. Sanctions screening finishes before the response.
#    Skip this if the wallet is already listed under Overview.
curl -sS -X POST "$VANDA_API/v1/wallets" \\
  -H "Authorization: Bearer $VANDA_API_KEY" \\
  -H 'content-type: application/json' \\
  -H "Idempotency-Key: $(uuidgen)" \\
  --data @- <<JSON
{ "address": "$WALLET", "label": "Treasury" }
JSON

# 2. Ask for ${sgd(v.amountCents)} of coins. The answer says where to send the money.
curl -sS -X POST "$VANDA_API/v1/mints" \\
  -H "Authorization: Bearer $VANDA_API_KEY" \\
  -H 'content-type: application/json' \\
  -H "Idempotency-Key: $(uuidgen)" \\
  --data @- <<JSON | tee mint.json
{ "amountCents": ${v.amountCents}, "walletAddress": "$WALLET" }
JSON

# 3. Pay from your sandbox bank account, quoting the reference.
#    Your bank secret was shown once with your API key:
#    export BANK_ACCOUNT_SECRET=<secret>
curl -sS -X POST '${v.bankBase}/transfers' \\
  -H 'content-type: application/json' \\
  -H "x-account-secret: $BANK_ACCOUNT_SECRET" \\
  --data @- <<JSON
{
  "fromAccountId": "${v.accountId}",
  "toVirtualAccountNumber": "$(jq -r .mint.depositInstructions.virtualAccountNumber mint.json)",
  "amountCents": $(jq -r .mint.depositInstructions.amountCents mint.json),
  "reference": "$(jq -r .mint.depositInstructions.reference mint.json)"
}
JSON

# 4. Follow it: read the status, or open the tracking link in a browser.
curl -sS "$VANDA_API/v1/mints/$(jq -r .mint.id mint.json)" \\
  -H "Authorization: Bearer $VANDA_API_KEY" | jq -r .mint.status
jq -r .mint.trackingUrl mint.json
`;
}

/** Signs the EIP-2612 permit with the wallet's key and asks for a redemption. Values from GET /v1/config. */
export function nodeRedeem(config: PublicConfig, issuer: string): string {
  return `// redeem.mjs: sign a redemption permit with your wallet, then ask the issuer to redeem.
// Needs Node 20 or newer and viem:   npm install viem
// Run:   PRIVATE_KEY=0x... VANDA_API_KEY=... node redeem.mjs 25.00
import { randomUUID } from "node:crypto";
import { createPublicClient, http, parseAbi, parseSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// From GET ${issuer}/v1/config
const ISSUER = "${issuer}";
const RPC_URL = "${config.chain.rpcUrl}";
const CHAIN_ID = ${config.chain.id}; // ${config.chain.name}
const TOKEN = { name: "${config.token.name}", address: "${config.token.address}", decimals: ${config.token.decimals} };
const SPENDER = "${config.permitSpender}"; // the issuer's minter key; it collects the coins

const account = privateKeyToAccount(process.env.PRIVATE_KEY);
const amountCents = Math.round(Number(process.argv[2] ?? "1.00") * 100);
const value = BigInt(amountCents) * 10n ** BigInt(TOKEN.decimals - 2); // 1 cent = 10^(decimals-2) units

const chain = createPublicClient({ transport: http(RPC_URL) });
const nonce = await chain.readContract({
  address: TOKEN.address,
  abi: parseAbi(["function nonces(address) view returns (uint256)"]),
  functionName: "nonces",
  args: [account.address],
});
const deadline = Math.floor(Date.now() / 1000) + 30 * 60; // valid for 30 minutes

const signature = await account.signTypedData({
  domain: { name: TOKEN.name, version: "1", chainId: CHAIN_ID, verifyingContract: TOKEN.address },
  types: {
    Permit: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  },
  primaryType: "Permit",
  message: { owner: account.address, spender: SPENDER, value, nonce, deadline: BigInt(deadline) },
});
const { r, s, v, yParity } = parseSignature(signature);

const res = await fetch(\`\${ISSUER}/v1/redemptions\`, {
  method: "POST",
  headers: {
    authorization: \`Bearer \${process.env.VANDA_API_KEY}\`,
    "content-type": "application/json",
    "idempotency-key": randomUUID(),
  },
  body: JSON.stringify({
    walletAddress: account.address,
    amountCents,
    permit: { deadline, v: v !== undefined ? Number(v) : yParity + 27, r, s },
  }),
});
const body = await res.json();
console.log(res.status, JSON.stringify(body, null, 2));
if (res.ok) console.log("Follow it:", body.redemption.trackingUrl);
`;
}

export function Quickstart({ partner, apiKey, config }: { partner: Partner; apiKey: string; config: PublicConfig | null }) {
  const [reveal, setReveal] = useState(false);
  const firstWallet = partner.wallets.find((w) => w.status === "active")?.address ?? partner.wallets[0]?.address ?? null;
  const policy = config?.policy;
  // A first mint small enough for the written policy to approve by itself, when there is such a policy.
  const amountCents = policy
    ? Math.max(policy.minMintCents, policy.autoApproveMaxCents > 0 ? Math.min(100_00, policy.autoApproveMaxCents) : 100_00)
    : 100_00;
  const values: Values = {
    issuer: ISSUER_URL,
    key: apiKey,
    wallet: firstWallet,
    accountId: partner.bank.accountId,
    bankBase: (config?.bank.baseUrl ?? "").replace(/\/+$/, ""),
    amountCents,
  };
  const shell = shellQuickstart(values);
  const shellShown = reveal ? shell : shellQuickstart({ ...values, key: mask(apiKey) });

  return (
    <div className="dev-stack">
      <article className="card">
        <header className="section-head row">
          <div>
            <h3>From zero to coins, by curl</h3>
            <p className="hint">
              Filled in with your issuer, key, wallet and bank account. The copy button copies the real key; the screen
              shows it shortened.
            </p>
          </div>
          <label className="switch">
            <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
            <span>Show the key</span>
          </label>
        </header>
        {!config ? (
          <p className="empty">Loading the issuer's public configuration (GET /v1/config)…</p>
        ) : (
          <CodeBlock
            title="Register, mint, pay, follow"
            code={shell}
            display={shellShown}
            note={
              policy && policy.autoApproveMaxCents >= amountCents
                ? `${sgd(amountCents)} is within the written policy's ${sgd(policy.autoApproveMaxCents)}, so no officer is needed and the whole flow runs by itself.`
                : "Above the written policy's limit an officer approves in the issuer console before coins are created."
            }
          />
        )}
      </article>

      <article className="card">
        <h3>Redeem from your own wallet, in Node</h3>
        <p className="hint">
          Your wallet signs an EIP-2612 permit that lets the issuer collect the coins, then destroy them and pay you the
          cash. No gas is needed in your wallet.
        </p>
        {config ? (
          <CodeBlock title="redeem.mjs" code={nodeRedeem(config, ISSUER_URL)} />
        ) : (
          <p className="empty">Loading the token address, chain id and permit spender from GET /v1/config…</p>
        )}
      </article>

      <article className="card docs-link">
        <Icon name="book" size={22} />
        <div>
          <h3>Full API reference</h3>
          <p className="hint">Every endpoint, field and error code, generated from the running issuer.</p>
        </div>
        <div className="actions">
          <DocsLink className="btn">
            Open the docs <Icon name="link" size={14} />
          </DocsLink>
          <a className="btn ghost" href={publicApi.openApiUrl} target="_blank" rel="noreferrer">
            OpenAPI 3.1 JSON
          </a>
        </div>
      </article>
    </div>
  );
}
