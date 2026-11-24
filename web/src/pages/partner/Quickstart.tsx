import { useRef, useState, type ReactNode } from "react";
import type { Partner, PublicConfig } from "../../../../shared/api-v1";
import { ISSUER_URL, publicApi } from "../../api";
import { mask, sgd, sgdShort, short } from "../../format";
import { Icon, type GlyphName } from "../../components/Glyphs";
import { CodeView, type CodeViewHandle, type Lang } from "../../components/CodeView";
import { CopyButton } from "../../components/ui";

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

// 1. Read your wallet's permit nonce from the chain.
const chain = createPublicClient({ transport: http(RPC_URL) });
const nonce = await chain.readContract({
  address: TOKEN.address,
  abi: parseAbi(["function nonces(address) view returns (uint256)"]),
  functionName: "nonces",
  args: [account.address],
});
const deadline = Math.floor(Date.now() / 1000) + 30 * 60; // valid for 30 minutes

// 2. Sign the permit. Signing is free: nothing is sent to the chain.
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

// 3. Ask the issuer to redeem. It collects the coins, destroys them and pays you.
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

type Recipe = "mint" | "redeem";

interface Guide {
  id: Recipe;
  tab: string;
  icon: GlyphName;
  file: string;
  lang: Lang;
  title: string;
  blurb: string;
  needs: ReactNode[];
  set: { name: string; what: string }[];
  steps: { label: string; at: string }[];
}

function guides(amountCents: number): Guide[] {
  return [
    {
      id: "mint",
      tab: "Get coins",
      icon: "code",
      file: "quickstart.sh",
      lang: "shell",
      title: "Get coins, by curl",
      blurb: "The whole issuance from a terminal: register a wallet, ask for coins, pay from your bank, follow it.",
      needs: [
        <>
          <code>curl</code>, <code>jq</code> and <code>uuidgen</code>
        </>,
        "bash or zsh",
      ],
      set: [{ name: "BANK_ACCOUNT_SECRET", what: "in your invitation" }],
      steps: [
        { label: "Register your wallet", at: "# 1." },
        { label: `Ask for ${sgdShort(amountCents)} of coins`, at: "# 2." },
        { label: "Pay from your bank", at: "# 3." },
        { label: "Follow it to the end", at: "# 4." },
      ],
    },
    {
      id: "redeem",
      tab: "Cash out",
      icon: "wallet",
      file: "redeem.mjs",
      lang: "js",
      title: "Cash out, in Node.js",
      blurb: "Your wallet signs a permit (EIP-2612); the issuer collects and destroys the coins, then pays you. No gas.",
      needs: [
        "Node.js 20+",
        <>
          <code>npm install viem</code>
        </>,
      ],
      set: [
        { name: "PRIVATE_KEY", what: "the wallet with the coins" },
        { name: "VANDA_API_KEY", what: "your API key" },
      ],
      steps: [
        { label: "Your issuer's settings", at: "// From GET" },
        { label: "Read the permit nonce", at: "// 1." },
        { label: "Sign the permit, free", at: "// 2." },
        { label: "Ask for the cash", at: "// 3." },
      ],
    },
  ];
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Quickstart({ partner, apiKey, config }: { partner: Partner; apiKey: string; config: PublicConfig | null }) {
  const [reveal, setReveal] = useState(false);
  const [which, setWhich] = useState<Recipe>("mint");
  const view = useRef<CodeViewHandle>(null);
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
  const all = guides(amountCents);
  const g = all.find((x) => x.id === which) ?? all[0];
  const code = !config ? "" : which === "mint" ? shellQuickstart(values) : nodeRedeem(config, ISSUER_URL);
  const shown = which === "mint" && !reveal ? shellQuickstart({ ...values, key: mask(apiKey) }) : code;

  const filled =
    which === "mint"
      ? `Already filled in: your issuer, API key, wallet${firstWallet ? ` ${short(firstWallet, 4)}` : ""} and bank account.`
      : "Already filled in: issuer, chain and coin address.";

  const note =
    which === "mint" && policy
      ? policy.autoApproveMaxCents >= amountCents
        ? `${sgd(amountCents)} is within the written policy, so it runs start to finish with no officer.`
        : "Above the written policy's limit, an officer approves in the issuer console first."
      : null;

  return (
    <article className="card quickstart">
      <aside className="qs-guide">
        <div className="tabs qs-tabs" role="tablist" aria-label="Sample">
          {all.map((r) => (
            <button
              key={r.id}
              type="button"
              role="tab"
              aria-selected={r.id === which}
              className={r.id === which ? "on" : ""}
              onClick={() => setWhich(r.id)}
            >
              <Icon name={r.icon} size={15} />
              {r.tab}
            </button>
          ))}
        </div>

        <div className="qs-intro">
          <h3>{g.title}</h3>
          <p className="hint">{g.blurb}</p>
          <p className="qs-filled">
            <Icon name="check" size={13} />
            {filled}
          </p>
        </div>

        <section className="qs-block" aria-label="Steps in the code">
          <h4>Steps</h4>
          <ol className="qs-steps">
            {g.steps.map((st, i) => (
              <li key={st.at}>
                <button type="button" onClick={() => view.current?.jumpTo(st.at)}>
                  <span className="qs-num">{which === "redeem" ? (i === 0 ? "·" : i) : i + 1}</span>
                  {st.label}
                </button>
              </li>
            ))}
          </ol>
        </section>

        <section className="qs-block" aria-label="Before you run it">
          <h4>Before you run it</h4>
          <ul className="qs-needs">
            <li>
              <Icon name="code" size={13} />
              <span>
                {g.needs.map((n, i) => (
                  <span key={i}>
                    {i > 0 && " · "}
                    {n}
                  </span>
                ))}
              </span>
            </li>
            {g.set.map((x) => (
              <li key={x.name}>
                <Icon name="keys" size={13} />
                <span>
                  Set <code>{x.name}</code>: {x.what}
                </span>
              </li>
            ))}
          </ul>
        </section>

      </aside>

      <div className="qs-code">
        {!config ? (
          <p className="empty">Loading the issuer's public configuration (GET /v1/config)…</p>
        ) : (
          <CodeView
            ref={view}
            key={which}
            code={shown}
            lang={g.lang}
            label={g.title}
            head={
              <>
                <span className="cv-file">
                  <Icon name={g.icon} size={14} />
                  {g.file}
                  <span className="cv-lang">{g.lang === "shell" ? "bash" : "Node.js"}</span>
                </span>
                <span className="cv-tools">
                  {which === "mint" && (
                    <label className="switch small">
                      <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
                      <span>Show key</span>
                    </label>
                  )}
                  {which === "redeem" && (
                    <button type="button" className="btn ghost tiny" onClick={() => download(g.file, code)}>
                      <Icon name="arrow" size={13} />
                      Download
                    </button>
                  )}
                  <CopyButton text={code} what={g.file} />
                </span>
              </>
            }
          />
        )}
        <p className="qs-foot">
          {note && <span>{note}</span>}
          <a href={publicApi.openApiUrl} target="_blank" rel="noreferrer">
            OpenAPI 3.1 JSON <Icon name="link" size={12} />
          </a>
        </p>
      </div>
    </article>
  );
}
