import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { isAddress } from "viem";
import type { AppConfig, Hex } from "../../../../shared/types";
import type { CreatePartnerBody, KeyHealth, Partner, PartnerCredentials } from "../../../../shared/api-v1";
import { errorText } from "../../api";
import { mask, sgdShort, short, stamp, toCents } from "../../format";
import { Link } from "../../router";
import type { Demo } from "../../useDemo";
import { TxLink } from "../../components/TxLink";
import { Icon } from "../../components/Glyphs";
import { Alert, CodeBlock, CopyButton, CopyField, InfoTip, Pill, useAction, WalletPill } from "../../components/ui";

const COUNTRIES = [
  ["SG", "Singapore"],
  ["MY", "Malaysia"],
  ["ID", "Indonesia"],
  ["HK", "Hong Kong"],
  ["JP", "Japan"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
] as const;

/** What each key may do on the coin's contract (FiatStablecoin.sol), in a line. */
const ROLE_DOES: Record<KeyHealth["role"], string> = {
  admin: "Gives and takes away the other keys' duties",
  masterMinter: "Sets how much the minter may create",
  minter: "Creates and destroys coins, within that limit",
  pauser: "Stops every transfer at once, and restarts",
  compliance: "Freezes and unfreezes a single wallet",
  attestor: "Publishes the proof of cash on-chain",
};

/** "9999.995995" → "9,999.996". */
const eth = (value: string) => {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en-SG", { minimumFractionDigits: 3, maximumFractionDigits: 3 }) : value;
};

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
    `Partner portal: ${origin}/partner`,
    "",
    `Your API key: ${v.apiKey}`,
    `Your test bank account id: ${v.bankAccountId}`,
    rotated
      ? "Your test bank secret: keep using the one from your first invitation."
      : `Your test bank secret: ${v.bankSecret}`,
    "",
    "Three steps:",
    "1. Keep this email: it holds your portal link, API key and test bank login.",
    "2. Open the partner portal and press the five buttons in Try it. No coding needed.",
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
        The partner pastes the API key into the <Link href="/partner">partner portal</Link> and presses the five
        buttons in Try it.
      </p>
    </ShownOnce>
  );
}

/* ───────────── Partners ───────────── */

function CreatePartner({ demo, onCreated, onCancel }: { demo: Demo; onCreated: (c: PartnerCredentials) => void; onCancel?: () => void }) {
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
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Brightmoor Exports Pte. Ltd." autoComplete="off" />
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
        {onCancel && (
          <button className="btn ghost" type="button" onClick={onCancel} disabled={act.busy !== null}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** One partner: who it is, how it pays in, its wallets, and what an admin can do with it. */
function PartnerRow({ demo, p, kind, onRotated, onChanged }: { demo: Demo; p: Partner; kind: "active" | "demo" | "removed"; onRotated: (p: Partner, key: string) => void; onChanged: () => void }) {
  const act = useAction();
  const [confirm, setConfirm] = useState<"rotate" | "remove" | null>(null);
  return (
    <li className={kind === "removed" ? "removed" : ""}>
      <div className="partner-main">
        <b>{p.name}</b>
        <span className="mono">{p.id}</span>
        {kind === "removed" ? <span className="chip">Removed {p.archivedAt ? stamp(p.archivedAt) : ""}</span> : <WalletPill status={p.status} />}
      </div>
      <dl className="facts">
        <div>
          <dt>Country</dt>
          <dd>{p.country}</dd>
        </div>
        <div>
          <dt>
            Pays in to
            <InfoTip about="the pay-in number">
              A number at the trust bank that belongs to this partner alone. Money sent to it lands in the trust
              account, is matched to this partner, and becomes coins in their first wallet.
            </InfoTip>
          </dt>
          <dd className="mono">{p.bank.standingVirtualAccountNumber ?? "none"}</dd>
        </div>
        <div>
          <dt>
            Their bank account
            <InfoTip about="their bank account">
              The partner's own account. Their payments come from it, and their cash-outs are paid back into it.
            </InfoTip>
          </dt>
          <dd className="mono">{p.bank.accountId}</dd>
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
              <TxLink hash={w.address} address chain={demo.state!.config.chain} />
              {w.label && <span>{w.label}</span>}
              <WalletPill status={w.status} />
            </li>
          ))}
        </ul>
      )}
      {act.error && <Alert text={act.error} onClose={act.clear} />}
      <div className="actions">
        {confirm === "rotate" && (
          <>
            <span className="hint">The current key stops working at once.</span>
            <button
              className="btn danger solid small"
              disabled={act.busy !== null}
              onClick={() =>
                act.run(`rotate-${p.id}`, async () => {
                  const res = await demo.api.rotateKey(p.id);
                  setConfirm(null);
                  onRotated(p, res.apiKey);
                })
              }
            >
              <Icon name="keys" size={14} />
              {act.busy === `rotate-${p.id}` ? "Rotating…" : "Rotate now"}
            </button>
            <button className="btn ghost small" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </>
        )}
        {confirm === "remove" && (
          <>
            <span className="hint">
              {kind === "demo" ? "It leaves this list." : "Its API key stops working and it leaves this list."} Its payments and books stay on record.
            </span>
            <button
              className="btn danger solid small"
              disabled={act.busy !== null}
              onClick={() =>
                act.run(`remove-${p.id}`, async () => {
                  await demo.api.archivePartner(p.id);
                  setConfirm(null);
                  onChanged();
                })
              }
            >
              <Icon name="trash" size={14} />
              {act.busy === `remove-${p.id}` ? "Removing…" : "Remove now"}
            </button>
            <button className="btn ghost small" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </>
        )}
        {confirm === null && kind === "removed" && (
          <>
            <button
              className="btn small"
              disabled={act.busy !== null}
              onClick={() =>
                act.run(`restore-${p.id}`, async () => {
                  await demo.api.restorePartner(p.id);
                  onChanged();
                })
              }
            >
              {act.busy === `restore-${p.id}` ? "Restoring…" : "Restore"}
            </button>
            {p.createdVia !== "showroom" && <span className="hint">Its old key stays off: after restoring, rotate one to let it back in.</span>}
          </>
        )}
        {confirm === null && kind !== "removed" && (
          <>
            {kind === "active" && (
              <button className="btn small" onClick={() => setConfirm("rotate")}>
                <Icon name="keys" size={14} />
                Rotate API key
              </button>
            )}
            <button className="btn danger small" onClick={() => setConfirm("remove")}>
              <Icon name="trash" size={14} />
              Remove
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/**
 * The partners, in three groups: the ones an admin made and handed a key; the ones guided-demo runs
 * onboarded (folded, since anyone can start a run); and the removed, whose records stay.
 */
function PartnerList({
  demo,
  partners,
  onRotated,
  onChanged,
  action,
}: {
  demo: Demo;
  partners: Partner[] | null;
  onRotated: (p: Partner, key: string) => void;
  onChanged: () => void;
  action: ReactNode;
}) {
  if (!partners) return <p className="empty">Loading partners…</p>;
  const active = partners.filter((p) => !p.archivedAt && p.createdVia !== "showroom");
  const fromDemo = partners.filter((p) => !p.archivedAt && p.createdVia === "showroom");
  const removed = partners.filter((p) => p.archivedAt);
  const row = (p: Partner, kind: "active" | "demo" | "removed") => <PartnerRow key={p.id} demo={demo} p={p} kind={kind} onRotated={onRotated} onChanged={onChanged} />;
  return (
    <div className="card">
      <header className="admin-head">
        <h3>
          Partners <span className="admin-count">{active.length}</span>
        </h3>
        {action}
      </header>
      {active.length === 0 ? (
        <p className="empty">No partners yet. Add one above. Its API key is shown once, right after it is created.</p>
      ) : (
        <ul className="partner-list">{active.map((p) => row(p, "active"))}</ul>
      )}
      {fromDemo.length > 0 && (
        <details className="partner-group">
          <summary>
            From guided-demo runs <span className="admin-count">{fromDemo.length}</span>
            <small>Onboarded by whoever ran the guided demo. They have no API key.</small>
          </summary>
          <ul className="partner-list">{fromDemo.map((p) => row(p, "demo"))}</ul>
        </details>
      )}
      {removed.length > 0 && (
        <details className="partner-group">
          <summary>
            Removed <span className="admin-count">{removed.length}</span>
            <small>Off the list with their keys switched off. Their payments and books stay on record.</small>
          </summary>
          <ul className="partner-list">{removed.map((p) => row(p, "removed"))}</ul>
        </details>
      )}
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

/** Add partners, see them, rotate their keys. A tab of the console, admins only. */
export function Partners({ demo }: { demo: Demo }) {
  const [partners, setPartners] = useState<Partner[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creds, setCreds] = useState<PartnerCredentials | null>(null);
  const [rotated, setRotated] = useState<{ partner: Partner; apiKey: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [changed, setChanged] = useState(0);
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
  }, [demo.api, lastSeq, creds, changed]);

  return (
    <div className="admin-stack">
      {creds && <Credentials creds={creds} config={demo.state!.config} onDone={() => setCreds(null)} />}
      {rotated && (
        <RotatedKey partner={rotated.partner} apiKey={rotated.apiKey} config={demo.state!.config} onDone={() => setRotated(null)} />
      )}
      {/* The list is what an admin comes for; the form opens on request, or by itself when there is no one yet. */}
      {(adding || partners?.filter((p) => !p.archivedAt && p.createdVia !== "showroom").length === 0) && (
        <CreatePartner
          demo={demo}
          onCreated={(c) => {
            setCreds(c);
            setAdding(false);
          }}
          onCancel={partners?.length ? () => setAdding(false) : undefined}
        />
      )}
      {error && <Alert text={error} />}
      <PartnerList
        demo={demo}
        partners={partners}
        onRotated={(partner, apiKey) => setRotated({ partner, apiKey })}
        onChanged={() => setChanged((n) => n + 1)}
        action={
          !adding && (
            <button type="button" className="btn primary" onClick={() => setAdding(true)}>
              <Icon name="plus" size={14} />
              Add a partner
            </button>
          )
        }
      />
    </div>
  );
}

/* ───────────── Keys ───────────── */

/** The issuer's signing keys and their gas. A tab of the console, admins only. */
export function Keys({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { chain } = state.config;
  const keys = state.keys ?? [];
  return (
    <div className="card">
      <h3>Signing keys</h3>
      <p className="hint">
        One key per duty, so a stolen key can do only its own job. Each pays gas for its own transactions
        {chain.isLocalDevnet ? "; on the local devnet they never run low." : `, so on ${chain.name} someone must top them up.`}
      </p>
      {keys.length === 0 ? (
        <p className="empty">The issuer has not reported its keys yet.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">What it does</th>
                <th scope="col">Address</th>
                <th scope="col" className="num">
                  Gas balance
                </th>
                <th scope="col" className="keys-state">
                  <span className="sr-only">Enough gas?</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.role}>
                  <th scope="row">{ROLE_WORD[k.role] ?? k.role}</th>
                  <td className="keys-does">{ROLE_DOES[k.role] ?? ""}</td>
                  <td className="mono">
                    {state.config.chain.explorerAddressUrl ? (
                      <a href={`${state.config.chain.explorerAddressUrl}${k.address}`} target="_blank" rel="noreferrer">
                        {short(k.address)}
                      </a>
                    ) : (
                      short(k.address)
                    )}
                  </td>
                  <td className="num">{eth(k.balanceEth)} ETH</td>
                  <td className="keys-state">{k.low ? <Pill tone="fail" word="Low, top up" /> : <Pill tone="done" word="Enough" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
