import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Hex } from "../../../../shared/types";
import type { PublicConfig } from "../../../../shared/api-v1";
import { bankApi } from "../../api";
import { amount, mask, sgd, sgdShort, short, toCents } from "../../format";
import { Link, trackerHref } from "../../router";
import { setBankSecret, useBankSecrets } from "../../session";
import { createWallet, loadBrowserWallets, saveBrowserWallet, signRedemptionPermit, type BrowserWallet } from "../../wallet";
import { Icon } from "../../components/Glyphs";
import { Alert, CopyButton, Pill, StatusPill, useAction, WalletPill } from "../../components/ui";
import type { PartnerLoad } from "./usePartner";

/** Sandbox test money to add: the shortfall for this transfer, rounded up to the next S$1,000. */
const topUp = (needCents: number, haveCents: number) => Math.max(Math.ceil((needCents - haveCents) / 1_000_00) * 1_000_00, 1_000_00);

type StepState = "done" | "current" | "later";

/** One of the five steps. The label carries its number; the marker shows done, next or later. */
function Step({ label, state, children }: { label: string; state: StepState; children: ReactNode }) {
  return (
    <li className={`try-step ${state}`} aria-current={state === "current" ? "step" : undefined}>
      <span className="try-marker" aria-hidden="true">
        {state === "done" ? <Icon name="check" size={15} /> : null}
      </span>
      <div className="step-body">
        <h3>
          {label}
          {state === "done" && <span className="sr-only"> (done)</span>}
        </h3>
        {children}
      </div>
    </li>
  );
}

/** A plain-language button with the real API call it makes written small underneath. */
function ApiButton({ call, children, ...rest }: { call: string; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <span className="api-btn">
      <button className="btn primary" {...rest}>
        {children}
      </button>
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

  const saveSecret = () => {
    const s = secretInput.trim();
    if (!s) return;
    setBankSecret(partner.bank.accountId, s);
    setSecretInput("");
  };

  const shortfall = deposit && bankCents !== null && bankCents < deposit.amountCents ? topUp(deposit.amountCents, bankCents) : null;
  const fund = () =>
    act.run("fund", async () => {
      if (!secret || !bankBase) throw new Error("Paste your sandbox bank secret first.");
      if (shortfall === null) return;
      const { account } = await bankApi(bankBase).fund(partner.bank.accountId, secret, shortfall);
      setBankCents(account.balanceCents);
    });

  const transfer = () =>
    act.run("transfer", async () => {
      if (!deposit) throw new Error("Create a mint first. It says where to send the money.");
      if (!secret) throw new Error("Paste your sandbox bank secret first.");
      const { txn } = await bankApi(deposit.bankBaseUrl).transfer(secret, {
        fromAccountId: partner.bank.accountId,
        toVirtualAccountNumber: deposit.virtualAccountNumber,
        amountCents: deposit.amountCents,
        reference: deposit.reference,
      });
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

  const steps: boolean[] = [
    registered?.status === "active",
    Boolean(latestMint),
    Boolean(latestMint && latestMint.status !== "awaiting_funds" && latestMint.status !== "expired"),
    latestMint?.status === "completed",
    redemption?.status === "completed",
  ];
  const current = steps.findIndex((d) => !d);
  const stateOf = (i: number): StepState => (steps[i] ? "done" : i === current ? "current" : "later");
  const mintCents = toCents(mintValue);
  const autoMax = config?.policy.autoApproveMaxCents ?? 0;

  return (
    <div className="dev-stack">
      <article className="card">
        <h3>Try it in the browser</h3>
        <p className="hint">
          Press the five buttons in order. Each one makes the real call your own system would make, with your API key.
          Nothing is simulated: the wallet is screened, the bank moves test money, and the coins are created and destroyed
          on {config?.chain.name ?? "the chain"}.
        </p>
        {act.error && <Alert text={act.error} onClose={act.clear} />}
      </article>

      <ol className="try-steps">
        <Step label="1. Make a test wallet" state={stateOf(0)}>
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
              <p className="fine">Made in this browser. Its private key stays here and is never sent anywhere.</p>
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

        <Step label="2. Ask for coins" state={stateOf(1)}>
          <div className="fields">
            <label>
              Amount (S$)
              <input inputMode="decimal" value={mintValue} onChange={(e) => setMintValue(e.target.value)} />
            </label>
          </div>
          {autoMax > 0 && (
            <p className="fine">
              Up to {sgdShort(autoMax)} completes on its own. Above that, a {config?.brand.coinName ?? ""} officer approves it.
            </p>
          )}
          <div className="actions">
            <ApiButton call="POST /v1/mints" onClick={createMint} disabled={busy || registered?.status !== "active"}>
              {act.busy === "mint" ? "Asking…" : mintCents ? `Ask for ${sgdShort(mintCents)} of coins` : "Ask for coins"}
            </ApiButton>
            {latestMint && <StatusPill kind="mint" status={latestMint.status} />}
          </div>
          {registered?.status !== "active" && <p className="fine">Make the test wallet first.</p>}
        </Step>

        <Step label="3. Send the money from your bank" state={stateOf(2)}>
          {secret ? (
            <p className="try-line">
              Test bank account <span className="mono">{partner.bank.accountId}</span>
              {bankCents !== null && <span className="cash-ink mono">{sgd(bankCents)}</span>}
              <span className="fine">secret {mask(secret)} kept in this tab</span>
              <button className="btn tiny ghost" onClick={() => setBankSecret(partner.bank.accountId, null)}>
                Forget
              </button>
            </p>
          ) : (
            <div className="fields">
              <label>
                Your test bank secret (from your invitation)
                <input type="password" value={secretInput} onChange={(e) => setSecretInput(e.target.value)} autoComplete="off" />
              </label>
              <div className="actions">
                <button className="btn" onClick={saveSecret} disabled={!secretInput.trim()}>
                  Keep it in this tab
                </button>
              </div>
            </div>
          )}
          {deposit ? (
            <p className="hint">
              Pays <b>{sgd(deposit.amountCents)}</b> to account <span className="mono">{deposit.virtualAccountNumber}</span>{" "}
              with reference <span className="mono">{deposit.reference}</span>.
            </p>
          ) : (
            <p className="fine">{latestMint ? "Nothing is waiting for money." : "Ask for coins first. The answer says where to send the money."}</p>
          )}
          <div className="actions">
            <ApiButton call="POST /transfers (test bank)" onClick={transfer} disabled={busy || !deposit || !secret}>
              {act.busy === "transfer" ? "Sending…" : deposit ? `Send ${sgdShort(deposit.amountCents)} from your bank` : "Send the money from your bank"}
            </ApiButton>
            {secret && shortfall !== null && (
              <span className="api-btn">
                <button className="btn" onClick={fund} disabled={busy}>
                  {act.busy === "fund" ? "Adding…" : `Add ${sgdShort(shortfall)} of test money first`}
                </button>
                <code className="api-call">POST /accounts/:id/sandbox-fund</code>
              </span>
            )}
          </div>
          {sent && (
            <p className="result active" role="status">
              <Icon name="check" size={15} />
              The bank accepted transfer {sent}. The tracker shows when the issuer receives the bank's signed notice.
            </p>
          )}
        </Step>

        <Step label="4. Watch it live" state={stateOf(3)}>
          {latestMint ? (
            <div className="actions">
              <span className="api-btn">
                <Link className="btn primary" href={trackerHref(latestMint.trackingUrl)}>
                  Open the live tracker <Icon name="arrow" size={14} />
                </Link>
                <code className="api-call">GET /v1/flows/:id</code>
              </span>
              <StatusPill kind="mint" status={latestMint.status} />
            </div>
          ) : (
            <p className="fine">The live tracker opens here once you have asked for coins.</p>
          )}
        </Step>

        <Step label="5. Get cash back" state={stateOf(4)}>
          <div className="fields">
            <label>
              Amount ({symbol || "coins"})
              <input inputMode="decimal" value={redeemValue} onChange={(e) => setRedeemValue(e.target.value)} />
            </label>
          </div>
          <div className="actions">
            <ApiButton call="POST /v1/redemptions" onClick={redeem} disabled={busy || !wallet || !config || !held || held.balanceCents === 0}>
              {act.busy === "redeem" ? "Signing and sending…" : "Sign and get cash back"}
            </ApiButton>
            {redemption && (
              <>
                <StatusPill kind="redemption" status={redemption.status} />
                <Link className="btn ghost small" href={trackerHref(redemption.trackingUrl)}>
                  Live tracker <Icon name="arrow" size={13} />
                </Link>
              </>
            )}
          </div>
          <p className="fine">
            {!held || held.balanceCents === 0
              ? "The wallet has no coins yet. Finish steps 2 to 4 first."
              : "The wallet signs a permit here in the browser; the issuer collects the coins, destroys them and pays your bank."}
          </p>
        </Step>
      </ol>
    </div>
  );
}
