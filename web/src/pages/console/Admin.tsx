import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { isAddress } from "viem";
import type { AppConfig, Hex } from "../../../../shared/types";
import type { CreatePartnerBody, KeyHealth, Partner, PartnerCredentials } from "../../../../shared/api-v1";
import { errorText } from "../../api";
import { mask, sgdShort, short, stamp, toCents } from "../../format";
import { Link } from "../../router";
import type { Demo } from "../../useDemo";
import { Controls } from "../../components/Controls";
import { Icon } from "../../components/Glyphs";
import { Alert, CodeBlock, CopyButton, CopyField, Pill, useAction, WalletPill } from "../../components/ui";

const COUNTRIES = [
  ["SG", "Singapore"],
  ["MY", "Malaysia"],
  ["ID", "Indonesia"],
  ["HK", "Hong Kong"],
  ["JP", "Japan"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
] as const;

const ROLE_WORD: Record<KeyHealth["role"], string> = {
  admin: "Admin",
  masterMinter: "Master minter",
  minter: "Minter",
  pauser: "Pauser",
  compliance: "Compliance",
  attestor: "Attestor",
};

/* ───────────── Secrets shown once ───────────── */

function ShownOnce({ title, children, onDone }: { title: string; children: ReactNode; onDone: () => void }) {
  return (
    <section className="once" aria-labelledby="once-title" role="region">
      <header>
        <Icon name="eye" size={18} />
        <div>
          <h3 id="once-title">{title}</h3>
          <p>
            <b>Shown once.</b> The issuer keeps only a hash. Copy these now and pass them to the partner securely; they
            cannot be shown again.
          </p>
        </div>
      </header>
      {children}
      <div className="actions">
        <button className="btn" onClick={onDone}>
          <Icon name="check" size={15} />I have saved them
        </button>
      </div>
    </section>
  );
}

/* ───────────── The invitation email ───────────── */

interface InvitationValues {
  partnerName: string;
  coin: string;
  apiKey: string;
  bankAccountId: string;
  /** Null after a key rotation: the bank login did not change. */
  bankSecret: string | null;
  autoApproveMaxCents: number;
}

/** A ready-to-send plain-text invitation, built from the real credentials. */
export function invitationText(v: InvitationValues): string {
  const origin = window.location.origin;
  const rotated = v.bankSecret === null;
  const limit =
    v.autoApproveMaxCents > 0
      ? `Amounts up to ${sgdShort(v.autoApproveMaxCents)} complete on their own; larger ones need one of our officers, so tell us when you plan to try them.`
      : "Every amount needs one of our officers, so tell us when you plan to try one.";
  return [
    `Subject: Your ${v.coin} sandbox invitation`,
    "",
    `Hello ${v.partnerName},`,
    "",
    `You are invited to try ${v.coin}, a Singapore-dollar stablecoin sandbox. It runs on test money only.`,
    ...(rotated ? ["This email replaces your earlier API key, which no longer works."] : []),
    "",
    `Start here: ${origin}/start`,
    `Developer portal: ${origin}/developers`,
    "",
    `Your API key: ${v.apiKey}`,
    `Your test bank account id: ${v.bankAccountId}`,
    rotated
      ? "Your test bank secret: keep using the one from your first invitation."
      : `Your test bank secret: ${v.bankSecret}`,
    "",
    "Three steps:",
    "1. Keep this email: it holds your portal link, API key and test bank login.",
    "2. Open the developer portal and press the five buttons in Try it. No coding needed.",
    "3. Watch it live: the tracker shows each step as it happens.",
    "",
    limit,
    "",
    "These are test credentials for a sandbox with no real money. Keep them private.",
    "",
    `The ${v.coin} team`,
  ].join("\n");
}

function Invitation({ values, reveal }: { values: InvitationValues; reveal: boolean }) {
  const text = invitationText(values);
  const shown = reveal
    ? text
    : invitationText({ ...values, apiKey: mask(values.apiKey), bankSecret: values.bankSecret === null ? null : mask(values.bankSecret) });
  return (
    <section className="invite" aria-labelledby="invite-title">
      <header>
        <div>
          <h4 id="invite-title">Invitation email</h4>
          <p className="fine">Ready to send. The copy has the full key and secret; the screen shows them shortened unless revealed.</p>
        </div>
        <CopyButton text={text} what="invitation" label="Copy invitation" />
      </header>
      <textarea readOnly value={shown} rows={shown.split("\n").length + 1} aria-label="Invitation email text" />
    </section>
  );
}

function Credentials({ creds, config, onDone }: { creds: PartnerCredentials; config: AppConfig; onDone: () => void }) {
  const [reveal, setReveal] = useState(false);
  const show = (v: string) => (reveal ? v : mask(v));
  const env = [
    `VANDA_API_KEY=${creds.apiKey}`,
    `BANK_BASE_URL=${creds.bank.baseUrl}`,
    `BANK_ACCOUNT_ID=${creds.bank.accountId}`,
    `BANK_ACCOUNT_SECRET=${creds.bank.accountSecret}`,
  ].join("\n");
  const envShown = [
    `VANDA_API_KEY=${show(creds.apiKey)}`,
    `BANK_BASE_URL=${creds.bank.baseUrl}`,
    `BANK_ACCOUNT_ID=${creds.bank.accountId}`,
    `BANK_ACCOUNT_SECRET=${show(creds.bank.accountSecret)}`,
  ].join("\n");
  return (
    <ShownOnce title={`Credentials for ${creds.partner.name}`} onDone={onDone}>
      <label className="switch">
        <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
        <span>Show the secrets on screen</span>
      </label>
      <dl className="cred-grid">
        <CopyField label="API key" value={creds.apiKey} display={show(creds.apiKey)} />
        <CopyField label="Partner id" value={creds.partner.id} />
        <CopyField label="Sandbox bank" value={creds.bank.baseUrl} />
        <CopyField label="Bank account id" value={creds.bank.accountId} />
        <CopyField label="Bank account secret" value={creds.bank.accountSecret} display={show(creds.bank.accountSecret)} />
      </dl>
      <Invitation
        reveal={reveal}
        values={{
          partnerName: creds.partner.name,
          coin: config.brand.coinName,
          apiKey: creds.apiKey,
          bankAccountId: creds.bank.accountId,
          bankSecret: creds.bank.accountSecret,
          autoApproveMaxCents: config.policy.autoApproveMaxCents,
        }}
      />
      <CodeBlock title="For engineers: the same values as environment variables" code={env} display={envShown} />
      <p className="hint">
        The partner pastes the API key into the <Link href="/developers">developer portal</Link> and presses the five
        buttons in Try it.
      </p>
    </ShownOnce>
  );
}

/* ───────────── Partners ───────────── */

function CreatePartner({ demo, onCreated }: { demo: Demo; onCreated: (c: PartnerCredentials) => void }) {
  const act = useAction();
  const [name, setName] = useState("");
  const [country, setCountry] = useState("SG");
  const [wallet, setWallet] = useState("");
  const [maxOutstanding, setMaxOutstanding] = useState("");
  const [maxFlows, setMaxFlows] = useState("");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    act.run("create", async () => {
      const body: CreatePartnerBody = { name: name.trim(), country };
      if (!body.name) throw new Error("Enter the partner's legal name.");
      const w = wallet.trim();
      if (w) {
        if (!isAddress(w)) throw new Error("That wallet address is not a valid 0x address.");
        body.walletAddress = w as Hex;
      }
      const limits: CreatePartnerBody["limits"] = {};
      if (maxOutstanding.trim()) {
        const cents = toCents(maxOutstanding);
        if (cents === null) throw new Error("Enter the coin limit in Singapore dollars, or leave it empty.");
        limits.maxOutstandingCents = cents;
      }
      if (maxFlows.trim()) {
        const n = Number(maxFlows);
        if (!Number.isInteger(n) || n <= 0) throw new Error("Flows per day must be a whole number above zero.");
        limits.maxFlowsPerDay = n;
      }
      if (Object.keys(limits).length) body.limits = limits;
      onCreated(await demo.api.createPartner(body));
      setName("");
      setWallet("");
    });
  };

  return (
    <form className="card" onSubmit={submit}>
      <h3>Add a partner</h3>
      <p className="hint">
        Creates the partner, screens its first wallet if you give one, opens its sandbox bank account and issues an API
        key.
      </p>
      <div className="fields">
        <label>
          Legal name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kallang Trading Pte Ltd" autoComplete="off" />
        </label>
        <label>
          Country
          <select value={country} onChange={(e) => setCountry(e.target.value)}>
            {COUNTRIES.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          First wallet (optional)
          <input value={wallet} onChange={(e) => setWallet(e.target.value)} placeholder="0x…" className="mono-input" autoComplete="off" spellCheck={false} />
        </label>
      </div>
      <details className="more">
        <summary>Sandbox limits</summary>
        <div className="fields">
          <label>
            Most coins it may hold (S$)
            <input inputMode="decimal" value={maxOutstanding} onChange={(e) => setMaxOutstanding(e.target.value)} placeholder="Default S$1,000,000" />
          </label>
          <label>
            Mints and redemptions per day
            <input inputMode="numeric" value={maxFlows} onChange={(e) => setMaxFlows(e.target.value)} placeholder="Default 50" />
          </label>
        </div>
      </details>
      {act.error && <Alert text={act.error} onClose={act.clear} />}
      <div className="actions">
        <button className="btn primary" type="submit" disabled={act.busy !== null}>
          {act.busy === "create" ? "Screening and creating…" : "Create partner"}
        </button>
      </div>
    </form>
  );
}

function PartnerList({ demo, partners, onRotated }: { demo: Demo; partners: Partner[] | null; onRotated: (p: Partner, key: string) => void }) {
  const act = useAction();
  const [confirm, setConfirm] = useState<string | null>(null);

  if (!partners) return <p className="empty">Loading partners…</p>;
  if (partners.length === 0) {
    return <p className="empty">No partners yet. Add one above. Its API key is shown once, right after it is created.</p>;
  }
  return (
    <div className="card">
      <h3>Partners</h3>
      {act.error && <Alert text={act.error} onClose={act.clear} />}
      <ul className="partner-list">
        {partners.map((p) => (
          <li key={p.id}>
            <div className="partner-main">
              <b>{p.name}</b>
              <span className="mono">{p.id}</span>
              <WalletPill status={p.status} />
            </div>
            <dl className="facts">
              <div>
                <dt>Country</dt>
                <dd>{p.country}</dd>
              </div>
              <div>
                <dt>Bank account</dt>
                <dd className="mono">{p.bank.accountId}</dd>
              </div>
              <div>
                <dt>Standing deposit number</dt>
                <dd className="mono">{p.bank.standingVirtualAccountNumber ?? "none"}</dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>{stamp(p.createdAt)}</dd>
              </div>
            </dl>
            {p.wallets.length > 0 && (
              <ul className="wallet-chips">
                {p.wallets.map((w) => (
                  <li key={w.address}>
                    <span className="mono">{short(w.address)}</span>
                    {w.label && <span>{w.label}</span>}
                    <WalletPill status={w.status} />
                  </li>
                ))}
              </ul>
            )}
            <div className="actions">
              {confirm === p.id ? (
                <>
                  <span className="hint">The current key stops working at once.</span>
                  <button
                    className="btn danger small"
                    disabled={act.busy !== null}
                    onClick={() =>
                      act.run(`rotate-${p.id}`, async () => {
                        const res = await demo.api.rotateKey(p.id);
                        setConfirm(null);
                        onRotated(p, res.apiKey);
                      })
                    }
                  >
                    {act.busy === `rotate-${p.id}` ? "Rotating…" : "Rotate now"}
                  </button>
                  <button className="btn ghost small" onClick={() => setConfirm(null)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button className="btn small" onClick={() => setConfirm(p.id)}>
                  <Icon name="keys" size={14} />
                  Rotate API key
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RotatedKey({ partner, apiKey, config, onDone }: { partner: Partner; apiKey: string; config: AppConfig; onDone: () => void }) {
  const [reveal, setReveal] = useState(false);
  return (
    <ShownOnce title={`New API key for ${partner.name}`} onDone={onDone}>
      <label className="switch">
        <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
        <span>Show the key on screen</span>
      </label>
      <dl className="cred-grid">
        <CopyField label="API key" value={apiKey} display={reveal ? apiKey : mask(apiKey)} />
      </dl>
      <Invitation
        reveal={reveal}
        values={{
          partnerName: partner.name,
          coin: config.brand.coinName,
          apiKey,
          bankAccountId: partner.bank.accountId,
          bankSecret: null,
          autoApproveMaxCents: config.policy.autoApproveMaxCents,
        }}
      />
    </ShownOnce>
  );
}

function Partners({ demo }: { demo: Demo }) {
  const [partners, setPartners] = useState<Partner[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creds, setCreds] = useState<PartnerCredentials | null>(null);
  const [rotated, setRotated] = useState<{ partner: Partner; apiKey: string } | null>(null);
  const lastSeq = demo.state!.lastSeq;

  useEffect(() => {
    let cancelled = false;
    demo.api
      .partners()
      .then((r) => {
        if (cancelled) return;
        setPartners(r.partners);
        setError(null);
      })
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [demo.api, lastSeq, creds]);

  return (
    <div className="admin-stack">
      {creds && <Credentials creds={creds} config={demo.state!.config} onDone={() => setCreds(null)} />}
      {rotated && (
        <RotatedKey partner={rotated.partner} apiKey={rotated.apiKey} config={demo.state!.config} onDone={() => setRotated(null)} />
      )}
      <CreatePartner demo={demo} onCreated={setCreds} />
      {error && <Alert text={error} />}
      <PartnerList demo={demo} partners={partners} onRotated={(partner, apiKey) => setRotated({ partner, apiKey })} />
    </div>
  );
}

/* ───────────── Keys ───────────── */

function Keys({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { chain } = state.config;
  const keys = state.keys ?? [];
  return (
    <div className="card">
      <h3>Signing keys and their gas</h3>
      <p className="hint">
        One key per duty. Each pays gas for its own transactions
        {chain.isLocalDevnet ? "; on the local devnet they never run low." : `, so on ${chain.name} someone must top them up.`}
      </p>
      {keys.length === 0 ? (
        <p className="empty">The issuer has not reported its keys yet.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Duty</th>
                <th scope="col">Address</th>
                <th scope="col" className="num">
                  Balance
                </th>
                <th scope="col">Gas</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.role}>
                  <th scope="row">{ROLE_WORD[k.role] ?? k.role}</th>
                  <td className="mono">
                    {state.config.chain.explorerAddressUrl ? (
                      <a href={`${state.config.chain.explorerAddressUrl}${k.address}`} target="_blank" rel="noreferrer">
                        {short(k.address)}
                      </a>
                    ) : (
                      short(k.address)
                    )}
                  </td>
                  <td className="num">{k.balanceEth} ETH</td>
                  <td>{k.low ? <Pill tone="fail" word="Low, top up" /> : <Pill tone="done" word="Enough" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ───────────── Admin section ───────────── */

type Tab = "partners" | "controls" | "keys";

export function Admin({ demo }: { demo: Demo }) {
  const [tab, setTab] = useState<Tab>("partners");
  const act = useAction();
  const low = (demo.state!.keys ?? []).filter((k) => k.low);
  const tabs: [Tab, string][] = [
    ["partners", "Partners"],
    ["controls", "Controls"],
    ["keys", low.length ? `Keys (${low.length} low)` : "Keys"],
  ];

  return (
    <section className="panel admin" aria-labelledby="admin-title">
      <header className="section-head row">
        <div>
          <h2 id="admin-title">Administration</h2>
          <p>Partners, the coin's emergency controls, and the health of the issuer's signing keys.</p>
        </div>
        <div className="tabs" role="tablist" aria-label="Administration">
          {tabs.map(([key, label]) => (
            <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "on" : ""} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      {low.length > 0 && tab !== "keys" && (
        <p className="alert wait" role="status">
          <Icon name="clock" size={16} />
          <span>
            {low.length} signing {low.length === 1 ? "key is" : "keys are"} low on gas: {low.map((k) => ROLE_WORD[k.role]).join(", ")}.
          </span>
        </p>
      )}
      {tab === "partners" && <Partners demo={demo} />}
      {tab === "controls" && (
        <>
          {act.error && <Alert text={act.error} onClose={act.clear} />}
          <Controls demo={demo} act={act} />
        </>
      )}
      {tab === "keys" && <Keys demo={demo} />}
    </section>
  );
}
