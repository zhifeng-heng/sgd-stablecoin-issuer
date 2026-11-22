import { useMemo, useState } from "react";
import type { Customer } from "../../../shared/types";
import type { Demo } from "../useDemo";
import { APPROVER_TOKENS, PRESENTER_MODE, bank } from "../api";
import { fromMint, fromRedemption, isPolicy, policyReason, verdictFor, type ApprovalItem } from "../approvals";
import { amount, clock, plural, sgd, short, toCents } from "../format";
import { Link, trackerHref } from "../router";
import { useStaff } from "../session";
import { createWallet, signRedemptionPermit } from "../wallet";
import { Controls } from "./Controls";
import { Icon } from "./Glyphs";
import { Alert, useAction, type Action } from "./ui";

/** Test money the sandbox bank credits to a new customer's own account, so they have something to send. */
const STARTING_CASH_CENTS = 1_000_000_00;

const COUNTRIES = [
  ["SG", "Singapore"],
  ["MY", "Malaysia"],
  ["ID", "Indonesia"],
  ["HK", "Hong Kong"],
  ["JP", "Japan"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
] as const;

type Tab = "issue" | "redeem" | "break";

function CustomerSelect({
  id,
  customers,
  value,
  onChange,
}: {
  id: string;
  customers: Customer[];
  value: string | undefined;
  onChange: (id: string) => void;
}) {
  return (
    <select id={id} value={value ?? ""} onChange={(e) => onChange(e.target.value)} disabled={customers.length === 0}>
      {customers.length === 0 && <option value="">No approved customer yet</option>}
      {customers.map((c) => (
        <option key={c.id} value={c.id}>
          {c.legalName}
        </option>
      ))}
    </select>
  );
}

/* ───────────────────────── Issue ───────────────────────── */

function IssueTab({
  demo,
  act,
  selected,
  setSelected,
}: {
  demo: Demo;
  act: Action;
  selected: string | undefined;
  setSelected: (id: string) => void;
}) {
  const state = demo.state!;
  const { config } = state;
  const [name, setName] = useState("");
  const [country, setCountry] = useState<string>("SG");
  const [wire, setWire] = useState("100,000.00");

  const active = state.customers.filter((c) => c.status === "active");
  const customer = active.find((c) => c.id === selected) ?? active[0];
  const identity = customer ? demo.identities[customer.walletAddress.toLowerCase()] : undefined;
  const bankBalance = customer ? demo.bankCents[customer.bankAccountId] : undefined;
  const pending: ApprovalItem[] = [
    ...state.mintRequests.filter((m) => m.status === "awaiting_approval").map(fromMint),
    ...state.redemptions.filter((r) => r.status === "awaiting_approval").map(fromRedemption),
  ];
  const latest = useMemo(
    () => [...state.customers].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null,
    [state.customers],
  );

  const onboard = () =>
    act.run("onboard", async () => {
      const legalName = name.trim();
      if (!legalName) throw new Error("Enter the customer's legal name first.");
      const wallet = createWallet();
      const { account, accountSecret } = await bank.openAccount(legalName);
      await bank.fund(account.id, accountSecret, STARTING_CASH_CENTS);
      demo.rememberIdentity(wallet.address, {
        privateKey: wallet.privateKey,
        bankAccountId: account.id,
        accountSecret,
      });
      const { customer: created } = await demo.api.createCustomer({
        legalName,
        country,
        walletAddress: wallet.address,
        bankAccountId: account.id,
      });
      setSelected(created.id);
      setName("");
    });

  const onboardListed = () =>
    act.run("listed", async () => {
      const legalName = name.trim() || "Sanctions test applicant";
      const sample = await demo.api.sampleListedWallet();
      const { account, accountSecret } = await bank.openAccount(legalName);
      demo.rememberIdentity(sample.address, { privateKey: null, bankAccountId: account.id, accountSecret });
      await demo.api.createCustomer({
        legalName,
        country,
        walletAddress: sample.address,
        bankAccountId: account.id,
      });
    });

  const sendWire = () =>
    act.run("wire", async () => {
      if (!customer?.virtualAccountNumber) throw new Error("Onboard a customer first.");
      if (!identity) throw new Error("This customer's bank login was created in another browser.");
      const cents = toCents(wire);
      if (cents === null) throw new Error("Enter an amount in Singapore dollars.");
      await bank.transfer(identity.accountSecret, {
        fromAccountId: identity.bankAccountId,
        toVirtualAccountNumber: customer.virtualAccountNumber,
        amountCents: cents,
        reference: `Buy ${config.token.symbol}`,
      });
    });

  return (
    <ol className="steps">
      <li className="step">
        <span className="step-no">1</span>
        <div className="step-body">
          <h3>Onboard a customer</h3>
          <p className="hint">
            Creates their wallet in this browser, then screens name and wallet against the live{" "}
            {config.sanctions.source} list.
          </p>
          <div className="fields">
            <label htmlFor="cust-name">
              Legal name
              <input
                id="cust-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Kallang Trading Pte Ltd"
                autoComplete="off"
              />
            </label>
            <label htmlFor="cust-country">
              Country
              <select id="cust-country" value={country} onChange={(e) => setCountry(e.target.value)}>
                {COUNTRIES.map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="actions">
            <button className="btn primary" onClick={onboard} disabled={act.busy !== null || !config.sanctions.loaded}>
              {act.busy === "onboard" ? "Screening…" : "Onboard and screen"}
            </button>
            <button className="btn ghost" onClick={onboardListed} disabled={act.busy !== null || !config.sanctions.loaded}>
              {act.busy === "listed" ? "Screening…" : "Try a sanctioned wallet"}
            </button>
          </div>
          {!config.sanctions.loaded && (
            <p className="hint bad">The sanctions list is not loaded, so onboarding is refused.</p>
          )}
          {latest && (
            <p className={`result ${latest.status}`}>
              <Icon name={latest.status === "blocked" ? "stop" : latest.status === "active" ? "check" : "shield"} size={15} />
              {latest.status === "active" &&
                `${latest.legalName} is approved. Deposit number ${latest.virtualAccountNumber}, wallet ${short(latest.walletAddress)}.`}
              {latest.status === "blocked" &&
                `${latest.legalName} was blocked${
                  latest.screening?.walletHit
                    ? `: wallet ${short(latest.walletAddress)} is listed${latest.screening.walletListedName ? ` under ${latest.screening.walletListedName}` : ""}.`
                    : latest.screening?.nameHits.length
                      ? `: the name matches ${latest.screening.nameHits[0].listedName}.`
                      : "."
                }`}
              {latest.status === "screening" && `${latest.legalName} is being screened.`}
            </p>
          )}
        </div>
      </li>

      <li className={`step${active.length === 0 ? " locked" : ""}`}>
        <span className="step-no">2</span>
        <div className="step-body">
          <h3>The customer sends cash</h3>
          <p className="hint">A bank transfer to their personal deposit number at {config.bank.name}.</p>
          <div className="fields">
            <label htmlFor="wire-customer">
              From
              <CustomerSelect id="wire-customer" customers={active} value={customer?.id} onChange={setSelected} />
            </label>
            <label htmlFor="wire-amount">
              Amount (S$)
              <input id="wire-amount" inputMode="decimal" value={wire} onChange={(e) => setWire(e.target.value)} />
            </label>
          </div>
          <div className="actions">
            <button className="btn primary" onClick={sendWire} disabled={act.busy !== null || !customer || !identity}>
              {act.busy === "wire" ? "Sending…" : "Send from the customer's bank"}
            </button>
            {bankBalance !== undefined && <span className="aside">{sgd(bankBalance)} of test money available</span>}
          </div>
          {customer && !identity && (
            <p className="hint bad">This customer's bank login lives in another browser, so this one cannot send for them.</p>
          )}
        </div>
      </li>

      <li className={`step${pending.length === 0 ? " locked" : ""}`}>
        <span className="step-no">3</span>
        <div className="step-body">
          <h3>Approve</h3>
          <p className="hint">
            {config.policy.autoApproveMaxCents > 0 && `Up to ${sgd(config.policy.autoApproveMaxCents)} the written policy approves. `}
            Above {sgd(config.policy.dualApprovalThresholdCents)}, two different officers must approve.
          </p>
          {pending.length === 0 ? (
            <p className="empty">Nothing is waiting for approval.</p>
          ) : (
            pending.map((item) => <ShowroomApproval key={item.id} demo={demo} act={act} item={item} />)
          )}
        </div>
      </li>
    </ol>
  );
}

/* ───────────────────────── Approvals in the showroom ───────────────────────── */

function ShowroomApproval({ demo, act, item }: { demo: Demo; act: Action; item: ApprovalItem }) {
  const state = demo.state!;
  const { policy } = state.config;
  const staff = useStaff();
  const who = state.customers.find((c) => c.id === item.customerId)?.legalName ?? "customer";
  const what = item.kind === "mint" ? `Issue ${sgd(item.amountCents)}` : `Redeem ${amount(item.amountCents)} ${state.config.token.symbol}`;
  const approvers = item.kind === "redemption" ? policy.approvers.filter((a) => a.id === policy.redemptionApproverId) : policy.approvers;
  const approve = (approverId?: string) =>
    item.kind === "mint" ? demo.api.approveMint(item.id, approverId) : demo.api.approveRedemption(item.id, approverId);
  const reject = (reason: string, approverId?: string) =>
    item.kind === "mint" ? demo.api.rejectMint(item.id, reason, approverId) : demo.api.rejectRedemption(item.id, reason, approverId);

  // Presenter mode: one presenter plays every officer. Otherwise the signed-in officer acts as themselves.
  const presenter = demo.api.auth.kind === "presenter";
  const verdict = !presenter && staff ? verdictFor(item, staff.user, policy) : null;
  const firstHolder = approvers.find((a) => APPROVER_TOKENS[a.id]);

  return (
    <div className="approval">
      <p>
        <strong>{what}</strong> for {who}. {item.approvals.length} of {item.requiredApprovals}{" "}
        {plural(item.requiredApprovals, "approval")} so far.
      </p>
      <p className="hint">{policyReason(item, policy)}</p>
      {item.approvals.length > 0 && (
        <ul className="approved-list">
          {item.approvals.map((a) => (
            <li key={a.approverId + a.at} className={isPolicy(a) ? "policy" : ""}>
              <Icon name={isPolicy(a) ? "book" : "check"} size={14} />
              {isPolicy(a) ? `Approved by written policy: ${a.approverLabel}` : `${a.approverLabel} approved`} at {clock(a.at)}
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        {presenter ? (
          <>
            {approvers.map((a) => {
              const done = item.approvals.some((x) => x.approverId === a.id);
              return (
                <button
                  key={a.id}
                  className={`btn key${done ? " turned" : ""}`}
                  disabled={done || act.busy !== null || !APPROVER_TOKENS[a.id]}
                  onClick={() => act.run(`approve-${a.id}`, async () => void (await approve(a.id)))}
                >
                  <Icon name={done ? "check" : "keys"} size={15} />
                  {done ? `${a.label} approved` : `Approve as ${a.label}`}
                </button>
              );
            })}
            {firstHolder && (
              <button
                className="btn ghost"
                disabled={act.busy !== null}
                onClick={() =>
                  act.run("reject", async () => void (await reject(`Declined by ${firstHolder.label}`, firstHolder.id)))
                }
              >
                {item.kind === "mint" ? "Reject and refund" : "Reject and return the coins"}
              </button>
            )}
          </>
        ) : (
          verdict && (
            <>
              <button
                className="btn key"
                disabled={!verdict.canApprove || act.busy !== null}
                onClick={() => act.run(`approve-${item.id}`, async () => void (await approve()))}
              >
                <Icon name="keys" size={15} />
                Approve as {staff!.user.displayName}
              </button>
              <button
                className="btn ghost"
                disabled={act.busy !== null || !verdict.canReject}
                onClick={() =>
                  act.run("reject", async () => void (await reject(`Declined by ${staff!.user.displayName}`)))
                }
              >
                {item.kind === "mint" ? "Reject and refund" : "Reject and return the coins"}
              </button>
            </>
          )
        )}
        <Link className="btn ghost small" href={trackerHref(item.trackingUrl)}>
          Tracker <Icon name="arrow" size={13} />
        </Link>
      </div>
      {verdict && <p className={`hint tone-${verdict.tone}`}>{verdict.note}</p>}
      {presenter && !firstHolder && (
        <p className="hint bad">No officer tokens are configured for this browser. Start the demo with npm run demo.</p>
      )}
    </div>
  );
}

/* ───────────────────────── Redeem ───────────────────────── */

function RedeemTab({
  demo,
  act,
  selected,
  setSelected,
}: {
  demo: Demo;
  act: Action;
  selected: string | undefined;
  setSelected: (id: string) => void;
}) {
  const state = demo.state!;
  const { config } = state;
  const [value, setValue] = useState("25,000.00");
  const eligible = state.customers.filter(
    (c) => c.status === "active" && demo.identities[c.walletAddress.toLowerCase()]?.privateKey,
  );
  const customer = eligible.find((c) => c.id === selected) ?? eligible[0];
  const held = customer ? (demo.walletCents[customer.walletAddress.toLowerCase()] ?? 0) : 0;

  const redeem = () =>
    act.run("redeem", async () => {
      if (!customer) throw new Error("No customer wallet in this browser holds coins yet.");
      const identity = demo.identities[customer.walletAddress.toLowerCase()];
      const cents = toCents(value);
      if (cents === null) throw new Error(`Enter an amount of ${config.token.symbol}.`);
      if (cents > held) throw new Error(`The wallet only holds ${amount(held)} ${config.token.symbol}.`);
      const permit = await signRedemptionPermit(config, config.roles.minter, identity.privateKey!, cents);
      await demo.api.redeem({ customerId: customer.id, amountCents: cents, permit });
    });

  return (
    <div className="pane">
      <h3>Swap coins back into cash</h3>
      <p className="hint">
        The customer signs the request inside their own wallet, here in the browser. The contract checks that signature,
        the coins are destroyed, and only then does cash leave the trust account.
      </p>
      <div className="fields">
        <label htmlFor="redeem-customer">
          Customer
          <CustomerSelect id="redeem-customer" customers={eligible} value={customer?.id} onChange={setSelected} />
        </label>
        <label htmlFor="redeem-amount">
          Amount ({config.token.symbol})
          <input id="redeem-amount" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
      </div>
      <div className="actions">
        <button className="btn primary" onClick={redeem} disabled={act.busy !== null || !customer || held === 0}>
          {act.busy === "redeem" ? "Signing and sending…" : "Sign in wallet and redeem"}
        </button>
        {customer && (
          <span className="aside">
            Wallet {short(customer.walletAddress)} holds {amount(held)} {config.token.symbol}
          </span>
        )}
      </div>
      {eligible.length === 0 && <p className="empty">Issue some coins first. There is nothing to redeem yet.</p>}
    </div>
  );
}

/* ───────────────────────── Try to break it ───────────────────────── */

function BreakTab({ demo, act }: { demo: Demo; act: Action }) {
  if (PRESENTER_MODE && demo.api.auth.kind === "presenter") return <Controls demo={demo} act={act} />;
  return (
    <div className="pane">
      <h3>Administrator controls live in the console</h3>
      <p className="hint">
        Freezing a wallet, pausing the coin, resetting the minting limit and the unbacked-mint test are real transactions
        signed by the issuer's keys, so they need an administrator's login.
      </p>
      <div className="actions">
        <Link className="btn primary" href="/console">
          Open the console <Icon name="arrow" size={14} />
        </Link>
      </div>
    </div>
  );
}

/* ───────────────────────── Deck ───────────────────────── */

export function Deck({ demo }: { demo: Demo }) {
  const [tab, setTab] = useState<Tab>("issue");
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const act = useAction();

  const tabs: [Tab, string][] = [
    ["issue", "Issue"],
    ["redeem", "Redeem"],
    ["break", "Try to break it"],
  ];

  return (
    <section className="deck" aria-label="Controls">
      <header className="section-head row">
        <div>
          <h2>Run it yourself</h2>
          <p>Every button calls the real services. Nothing here is scripted.</p>
        </div>
        <div className="tabs" role="tablist">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? "on" : ""}
              onClick={() => {
                setTab(key);
                act.clear();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {act.error && <Alert text={act.error} onClose={act.clear} />}

      {tab === "issue" && <IssueTab demo={demo} act={act} selected={selected} setSelected={setSelected} />}
      {tab === "redeem" && <RedeemTab demo={demo} act={act} selected={selected} setSelected={setSelected} />}
      {tab === "break" && <BreakTab demo={demo} act={act} />}
    </section>
  );
}
