import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Hex } from "../../../../shared/types";
import type { PublicConfig } from "../../../../shared/api-v1";
import { ApiFailure, bankApi } from "../../api";
import { amount, mask, sgd, sgdShort, short, toCents } from "../../format";
import { trackerHref, TrackerLink } from "../../router";
import { setBankSecret, useBankSecrets } from "../../session";
import { useFlow, useNow } from "../../useFlow";
import { createWallet, loadBrowserWallets, saveBrowserWallet, signRedemptionPermit, type BrowserWallet } from "../../wallet";
import { Icon } from "../../components/Glyphs";
import { Alert, CopyButton, Pill, StatusPill, useAction, WalletPill } from "../../components/ui";
import { SanctionsListLink } from "../../components/SanctionsList";
import { FlowLine } from "../tracker/FlowLine";
import type { PartnerLoad } from "./usePartner";

/** Sandbox test money to add: the shortfall for this transfer, rounded up to the next S$1,000. */
const topUp = (needCents: number, haveCents: number) => Math.max(Math.ceil((needCents - haveCents) / 1_000_00) * 1_000_00, 1_000_00);

/** The tracking link carries the token that lets this browser read the flow. */
function trackingToken(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url, window.location.origin).searchParams.get("t");
  } catch {
    return null;
  }
}

type StepState = "done" | "current" | "later";

/**
 * One of the five steps. Each one carries three things in a fixed order, so a reader always knows
 * where to look: what to do, what it will cost them in approvals, and what happened when they did it.
 */
function Step({
  label,
  state,
  why,
  open,
  pinned,
  onToggle,
  children,
}: {
  label: string;
  state: StepState;
  /** One line, in plain words, on why this step exists at all. Read before acting. */
  why?: ReactNode;
  /** Shown in full. The other steps fold to their title, so the page does not run to screens of scrolling. */
  open: boolean;
  /** The step you are on: always open, so it has nothing to toggle. */
  pinned: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const title = (
    <>
      {label}
      {state === "done" && <span className="sr-only"> (done)</span>}
    </>
  );
  return (
    <li className={`try-step ${state}${open ? " open" : " folded"}`} aria-current={state === "current" ? "step" : undefined}>
      <span className="try-marker" aria-hidden="true">
        {state === "done" ? <Icon name="check" size={15} /> : null}
      </span>
      <div className="step-body">
        <h3>
          {pinned ? (
            title
          ) : (
            <button type="button" className="try-toggle" aria-expanded={open} onClick={onToggle}>
              {title}
              <span className="try-toggle-word">{open ? "Hide" : state === "done" ? "Show what happened" : "Preview"}</span>
            </button>
          )}
        </h3>
        {open && why && <p className="try-why">{why}</p>}
        {open && children}
      </div>
    </li>
  );
}

/** What the step just did, in the partner's own terms. Shown only once the step is behind them. */
function Happened({ children }: { children: ReactNode }) {
  return (
    <p className="try-did">
      <Icon name="check" size={14} />
      <span>{children}</span>
    </p>
  );
}

/** A plain-language button with the real API call it makes written small underneath. */
/** The button, anything that belongs beside it (its latest status), and under it the call it makes. */
function ApiButton({
  call,
  beside,
  children,
  ...rest
}: { call: string; beside?: ReactNode; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <span className="api-btn">
      <span className="api-row">
        <button className="btn primary" {...rest}>
          {children}
        </button>
        {beside}
      </span>
      <code className="api-call">{call}</code>
    </span>
  );
}

/**
 * For people who do not write code: each button makes the real call a partner's system would make.
 * The test wallet's key is generated in this browser and stays in its local storage.
 */
export function TryIt({ load, config }: { load: PartnerLoad; config: PublicConfig | null }) {
  const { api, data, reload } = load;
  const partner = data!.partner;
  const act = useAction();
  const secrets = useBankSecrets();
  const secret = secrets?.[partner.bank.accountId] ?? null;

  const [wallets, setWallets] = useState<BrowserWallet[]>(() => loadBrowserWallets(partner.id));
  // Default to the largest amount that completes on its own, so a first try needs no officer.
  const [mintValue, setMintValue] = useState(() => amount(config?.policy.autoApproveMaxCents ? Math.min(1_000_00, config.policy.autoApproveMaxCents) : 100_00));
  const [redeemValue, setRedeemValue] = useState("10.00");
  const [secretInput, setSecretInput] = useState("");
  const [bankCents, setBankCents] = useState<number | null>(null);
  const [lastRedemption, setLastRedemption] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const wallet = wallets[wallets.length - 1] ?? null;
  const registered = wallet ? partner.wallets.find((w) => w.address.toLowerCase() === wallet.address.toLowerCase()) : undefined;
  const held = wallet ? data!.balances.find((b) => b.address.toLowerCase() === wallet.address.toLowerCase()) : undefined;
  const ours = data!.mints.filter((m) => wallet && m.walletAddress.toLowerCase() === wallet.address.toLowerCase());
  const latestMint = ours[0] ?? null;
  const awaiting = ours.find((m) => m.status === "awaiting_funds" && m.depositInstructions) ?? null;
  const deposit = awaiting?.depositInstructions ?? null;
  const bankBase = deposit?.bankBaseUrl ?? config?.bank.baseUrl ?? null;
  const redemption = lastRedemption ? data!.redemptions.find((r) => r.id === lastRedemption) : data!.redemptions.find((r) => wallet && r.walletAddress.toLowerCase() === wallet.address.toLowerCase());

  // The two flows this walkthrough is watching, read live with the token from their own tracking links,
  // so the line below moves here instead of in another tab.
  const mintFlow = useFlow(latestMint?.id ?? "", trackingToken(latestMint?.trackingUrl));
  const redeemFlow = useFlow(redemption?.id ?? "", trackingToken(redemption?.trackingUrl));
  const running = Boolean(
    (latestMint && mintFlow.view && mintFlow.view.status !== "completed") || (redemption && redeemFlow.view && redeemFlow.view.status !== "completed"),
  );
  const now = useNow(running);

  // The partner's own bank balance, read from the bank with the partner's own secret.
  useEffect(() => {
    if (!secret || !bankBase) {
      setBankCents(null);
      return;
    }
    let cancelled = false;
    bankApi(bankBase)
      .account(partner.bank.accountId, secret)
      .then(({ account }) => !cancelled && setBankCents(account.balanceCents))
      .catch(() => !cancelled && setBankCents(null));
    return () => {
      cancelled = true;
    };
  }, [secret, bankBase, partner.bank.accountId, data]);

  const makeWallet = () =>
    act.run("wallet", async () => {
      const fresh = createWallet();
      const saved = { address: fresh.address, privateKey: fresh.privateKey, createdAt: new Date().toISOString() };
      setWallets(saveBrowserWallet(partner.id, saved));
      await api.createWallet({ address: fresh.address, label: "Browser test wallet" });
      setSent(null);
      setLastRedemption(null);
      reload();
    });

  const register = () =>
    act.run("register", async () => {
      if (!wallet) return;
      await api.createWallet({ address: wallet.address, label: "Browser test wallet" });
      reload();
    });

  const createMint = () =>
    act.run("mint", async () => {
      if (!wallet) throw new Error("Create the test wallet first.");
      const cents = toCents(mintValue);
      if (cents === null) throw new Error("Enter an amount in Singapore dollars.");
      await api.createMint({ amountCents: cents, walletAddress: wallet.address as Hex });
      setSent(null);
      reload();
    });

  /**
   * The secret is checked against the bank before it is kept. A wrong one used to be stored quietly,
   * and the only symptom was a step that could not be finished.
   */
  const saveSecret = () =>
    act.run("secret", async () => {
      const value = secretInput.trim();
      if (!value) return;
      try {
        const { account } = await bankApi(bankBase ?? undefined).account(partner.bank.accountId, value);
        setBankCents(account.balanceCents);
      } catch (error) {
        if (error instanceof ApiFailure && (error.status === 401 || error.status === 404)) {
          throw new Error(
            "The sandbox bank did not accept that secret. It came with your API key, and it is not the API key itself: no vsk_ prefix, just letters and digits.",
          );
        }
        throw error;
      }
      setBankSecret(partner.bank.accountId, value);
      setSecretInput("");
    });

  /**
   * One press, because a partner's own bank would be one press. Test money is drawn first if the
   * account is short, then the transfer goes out quoting the reference the issuer asked for.
   */
  const payFromBank = () =>
    act.run("pay", async () => {
      if (!deposit) throw new Error("Ask for coins first: the answer says where the money goes.");
      if (!secret) throw new Error("Add your test bank secret first.");
      const bank = bankApi(deposit.bankBaseUrl);
      let have = bankCents ?? (await bank.account(partner.bank.accountId, secret)).account.balanceCents;
      if (have < deposit.amountCents) {
        const { account } = await bank.fund(partner.bank.accountId, secret, topUp(deposit.amountCents, have));
        have = account.balanceCents;
      }
      const { txn } = await bank.transfer(secret, {
        fromAccountId: partner.bank.accountId,
        toVirtualAccountNumber: deposit.virtualAccountNumber,
        amountCents: deposit.amountCents,
        reference: deposit.reference,
      });
      setBankCents(have - deposit.amountCents);
      setSent(txn.id);
      reload();
    });

  const redeem = () =>
    act.run("redeem", async () => {
      if (!wallet) throw new Error("Create the test wallet first.");
      if (!config) throw new Error("The issuer's public configuration has not loaded yet.");
      const cents = toCents(redeemValue);
      if (cents === null) throw new Error(`Enter an amount of ${config.token.symbol}.`);
      if (held && cents > held.balanceCents) throw new Error(`The wallet holds ${amount(held.balanceCents)} ${config.token.symbol}.`);
      const permit = await signRedemptionPermit(config, config.permitSpender, wallet.privateKey, cents);
      const { redemption: r } = await api.createRedemption({ walletAddress: wallet.address, amountCents: cents, permit });
      setLastRedemption(r.id);
      reload();
    });

  const symbol = config?.token.symbol ?? "";
  const busy = act.busy !== null;
  const autoMax = config?.policy.autoApproveMaxCents ?? 0;
  const dualMax = config?.policy.dualApprovalThresholdCents ?? 0;

  /** What this amount will ask of a person, said before the button is pressed rather than after. */
  const approvalNote = (cents: number | null): string => {
    if (cents === null || !config) return "";
    if (autoMax > 0 && cents <= autoMax) return "No officer: the written policy rule approves this on its own.";
    if (dualMax > 0 && cents <= dualMax) return "One officer approves this in the issuer console before any coin exists.";
    return "Two different officers must approve this. One cannot do it alone.";
  };

  const presets: number[] = [autoMax > 0 ? autoMax : 1_000_00, dualMax > 0 ? Math.round(dualMax / 2) : 5_000_00, dualMax > 0 ? dualMax * 5 : 50_000_00];

  const steps: boolean[] = [
    registered?.status === "active",
    Boolean(latestMint),
    Boolean(latestMint && latestMint.status !== "awaiting_funds" && latestMint.status !== "expired"),
    latestMint?.status === "completed",
    redemption?.status === "completed",
  ];
  const firstUndone = steps.findIndex((d) => !d);
  // All five done: the last step stays open, showing the completed redemption.
  const current = firstUndone === -1 ? steps.length - 1 : firstUndone;
  const stateOf = (i: number): StepState => (steps[i] ? "done" : i === current ? "current" : "later");
  // Open: the step you are on, plus one other you chose to look at. Finishing a step folds that one
  // away and opens the next, so paying flows straight into watching it happen.
  const [peek, setPeek] = useState<number | null>(null);
  useEffect(() => setPeek(null), [current]);
  const fold = (i: number) => ({
    open: i === current || i === peek,
    pinned: i === current,
    onToggle: () => setPeek((p) => (p === i ? null : i)),
  });
  const mintCents = toCents(mintValue);

  return (
    <div className="dev-stack">
      <div className="try-intro">
        <p className="hint">
          Five steps, one press each: the same calls your own system would make, with your key. Nothing is simulated, on{" "}
          {config?.chain.name ?? "the chain"} and at the sandbox bank.
        </p>
        {wallet && (
          <button type="button" className="btn ghost small" onClick={makeWallet} disabled={busy}>
            <Icon name="spark" size={14} />
            Start over
          </button>
        )}
      </div>
      {act.error && <Alert text={act.error} onClose={act.clear} />}

      <ol className="try-steps">
        <Step
          label="1. Make a test wallet"
          state={stateOf(0)}
          {...fold(0)}
          why="Coins can only be held by a wallet the issuer has screened. This one is made here, in this browser."
        >
          {wallet ? (
            <>
              <p className="try-line">
                <span className="mono" title={wallet.address}>
                  {short(wallet.address, 6)}
                </span>
                <CopyButton text={wallet.address} what="wallet address" label="" />
                {registered ? <WalletPill status={registered.status} /> : <Pill tone="neutral" word="Not registered" />}
                {held && (
                  <span className="coin-ink mono">
                    {amount(held.balanceCents)} {symbol}
                  </span>
                )}
              </p>
              {registered?.status === "active" ? (
                <Happened>
                  The address was checked against the <SanctionsListLink>OFAC sanctions list</SanctionsListLink> and cleared. Its private key never left this browser.
                </Happened>
              ) : (
                <p className="fine">Made in this browser. Its private key stays here and is never sent anywhere.</p>
              )}
              {!registered && (
                <ApiButton call="POST /v1/wallets" onClick={register} disabled={busy}>
                  {act.busy === "register" ? "Screening…" : "Register the wallet"}
                </ApiButton>
              )}
            </>
          ) : (
            <ApiButton call="POST /v1/wallets" onClick={makeWallet} disabled={busy}>
              {act.busy === "wallet" ? "Making and screening…" : "Make a test wallet"}
            </ApiButton>
          )}
        </Step>

        <Step
          label="2. Ask for coins"
          state={stateOf(1)}
          {...fold(1)}
          why="Asking creates nothing. It returns where to send the money, and a link that follows the request from here on."
        >
          <div className="amounts">
            {presets.map((cents) => (
              <button
                key={cents}
                type="button"
                className="amount-preset"
                aria-pressed={mintCents === cents}
                onClick={() => setMintValue(amount(cents))}
                disabled={busy}
              >
                <b>{sgdShort(cents)}</b>
                <small>{cents <= autoMax ? "no officer" : cents <= dualMax ? "one officer" : "two officers"}</small>
              </button>
            ))}
            <label className="amount-other">
              Or type an amount (S$)
              <input inputMode="decimal" value={mintValue} onChange={(e) => setMintValue(e.target.value)} />
            </label>
          </div>
          {mintCents !== null && <p className="try-rule">{approvalNote(mintCents)}</p>}
          <div className="actions">
            <ApiButton
              call="POST /v1/mints"
              onClick={createMint}
              disabled={busy || registered?.status !== "active"}
              beside={latestMint && <StatusPill kind="mint" status={latestMint.status} />}
            >
              {act.busy === "mint" ? "Asking…" : mintCents ? `Ask for ${sgdShort(mintCents)} of coins` : "Ask for coins"}
            </ApiButton>
          </div>
          {registered?.status !== "active" && <p className="fine">Make the test wallet first.</p>}
          {latestMint && (
            <Happened>
              Request {latestMint.id} for {sgd(latestMint.amountCents)} is open and nothing has been created.{" "}
              {approvalNote(latestMint.amountCents)}
            </Happened>
          )}
        </Step>

        <Step
          label="3. Pay from your bank"
          state={stateOf(2)}
          {...fold(2)}
          why="The money moves first, always. The issuer only acts on a payment its bank has actually received."
        >
          {secret ? (
            <p className="try-line">
              Test bank account <span className="mono">{partner.bank.accountId}</span>
              <span className="cash-ink mono">{bankCents === null ? "balance unreadable" : sgd(bankCents)}</span>
              <span className="fine">secret {mask(secret)} kept in this tab</span>
              <button className="btn tiny ghost" onClick={() => setBankSecret(partner.bank.accountId, null)}>
                Forget
              </button>
            </p>
          ) : (
            <div className="fields">
              <label>
                Your test bank secret (it came with your API key)
                <input
                  type="password"
                  value={secretInput}
                  onChange={(e) => setSecretInput(e.target.value)}
                  autoComplete="off"
                  placeholder="letters and digits, not your vsk_… API key"
                />
              </label>
              <div className="actions">
                <button className="btn" onClick={saveSecret} disabled={busy || !secretInput.trim()}>
                  {act.busy === "secret" ? "Checking with the bank…" : "Check it and keep it in this tab"}
                </button>
              </div>
            </div>
          )}
          {deposit ? (
            <p className="hint">
              One press pays <b>{sgd(deposit.amountCents)}</b> to account <span className="mono">{deposit.virtualAccountNumber}</span> quoting{" "}
              <span className="mono">{deposit.reference}</span>
              {bankCents !== null && bankCents < deposit.amountCents && <>, drawing the test money it needs first</>}.
            </p>
          ) : (
            <p className="fine">{latestMint ? "Nothing is waiting for money." : "Ask for coins first. The answer says where the money goes."}</p>
          )}
          <div className="actions">
            <ApiButton call="POST /accounts/:id/sandbox-fund → POST /transfers" onClick={payFromBank} disabled={busy || !deposit || !secret}>
              {act.busy === "pay" ? "Paying…" : deposit ? `Pay ${sgdShort(deposit.amountCents)} from my bank` : "Pay from my bank"}
            </ApiButton>
          </div>
          {sent && (
            <Happened>
              The bank accepted transfer {sent} and signed a notice to the issuer. Watch the next step receive it.
            </Happened>
          )}
        </Step>

        <Step
          label="4. Watch it happen"
          state={stateOf(3)}
          {...fold(3)}
          why="Each step below lights up only after it has really happened. Nothing here is a mock-up of progress."
        >
          {/* Both, not the view alone: after "Start over" the last request's view outlives it by one render. */}
          {mintFlow.view && latestMint ? (
            <>
              <div className="try-flow">
                <FlowLine view={mintFlow.view} now={now} />
              </div>
              <div className="actions">
                <StatusPill kind="mint" status={mintFlow.view.status} />
                <TrackerLink className="btn ghost small" to={trackerHref(latestMint.trackingUrl)}>
                  Open the full tracker <Icon name="link" size={13} />
                </TrackerLink>
              </div>
              {mintFlow.view.status === "completed" && (
                <Happened>
                  The cash is locked in the trust account, proof of it is on the chain, and the coins exist in your wallet.
                </Happened>
              )}
            </>
          ) : (
            <p className="fine">The live line appears here once you have asked for coins.</p>
          )}
        </Step>

        <Step
          label="5. Get cash back"
          state={stateOf(4)}
          {...fold(4)}
          why="Redeeming is the same promise in reverse: the coins are destroyed before the cash is released."
        >
          <div className="fields">
            <label>
              Amount ({symbol || "coins"})
              <input inputMode="decimal" value={redeemValue} onChange={(e) => setRedeemValue(e.target.value)} />
            </label>
          </div>
          <div className="actions">
            <ApiButton
              call="POST /v1/redemptions"
              onClick={redeem}
              disabled={busy || !wallet || !config || !held || held.balanceCents === 0}
              beside={redemption && <StatusPill kind="redemption" status={redemption.status} />}
            >
              {act.busy === "redeem" ? "Signing and sending…" : "Sign and get cash back"}
            </ApiButton>
          </div>
          <p className="fine">
            {!held || held.balanceCents === 0
              ? "The wallet has no coins yet. Finish steps 2 to 4 first."
              : "The wallet signs a permit here in the browser; the issuer collects the coins, destroys them and pays your bank."}
          </p>
          {redeemFlow.view && redemption && (
            <>
              <div className="try-flow">
                <FlowLine view={redeemFlow.view} now={now} />
              </div>
              {redeemFlow.view.status === "completed" && (
                <Happened>
                  The coins are gone for good and the cash is back in your test bank account. Supply and reserves agree again.
                </Happened>
              )}
            </>
          )}
        </Step>
      </ol>
    </div>
  );
}
