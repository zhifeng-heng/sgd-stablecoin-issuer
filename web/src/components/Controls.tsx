import { useMemo, useState } from "react";
import type { Customer, EventMap, Hex } from "../../../shared/types";
import type { Demo } from "../useDemo";
import { amount, sgd, short, toCents } from "../format";
import { Icon } from "./Glyphs";
import type { Action } from "./ui";

interface WalletOption {
  address: Hex;
  label: string;
}

/** Every active wallet the issuer knows, across customers and partners, once each. */
function walletOptions(customers: Customer[]): WalletOption[] {
  const seen = new Set<string>();
  const out: WalletOption[] = [];
  for (const c of customers) {
    if (c.status !== "active") continue;
    const wallets = c.wallets?.length ? c.wallets : [{ address: c.walletAddress, label: null, status: "active" as const }];
    for (const w of wallets) {
      if (w.status !== "active" || seen.has(w.address.toLowerCase())) continue;
      seen.add(w.address.toLowerCase());
      out.push({ address: w.address, label: `${c.legalName} · ${w.label ? `${w.label} · ` : ""}${short(w.address)}` });
    }
  }
  return out;
}

/** The admin controls: the unbacked-mint test, freeze, pause and the minting limit. Each is a real transaction. */
export function Controls({ demo, act }: { demo: Demo; act: Action }) {
  const state = demo.state!;
  const { config, token } = state;
  const [unbacked, setUnbacked] = useState("1,000,000.00");
  const [refused, setRefused] = useState<EventMap["guard.unbacked_mint.rejected"] | null>(null);
  const [target, setTarget] = useState<string>("");
  const [limit, setLimit] = useState("5,000,000.00");

  const wallets = useMemo(() => walletOptions(state.customers), [state.customers]);
  const chosen = wallets.find((w) => w.address === target) ?? wallets[0];

  // Frozen status: the issuer's index of on-chain state, kept current by freeze and unfreeze events.
  const frozen = useMemo(() => {
    const set = new Set<string>();
    for (const h of state.holders) if (h.frozen) set.add(h.address.toLowerCase());
    for (const e of demo.events) {
      if (e.type === "control.frozen") set.add(e.data.address.toLowerCase());
      if (e.type === "control.unfrozen") set.delete(e.data.address.toLowerCase());
    }
    return set;
  }, [state.holders, demo.events]);
  const isFrozen = chosen ? frozen.has(chosen.address.toLowerCase()) : false;

  return (
    <div className="pane tests">
      <article>
        <h3>Print money with no cash behind it</h3>
        <p className="hint">
          Sends a real mint order straight to the blockchain with nothing in the bank to match it. The contract compares
          it with the published proof of cash and refuses.
        </p>
        <div className="fields">
          <label htmlFor="unbacked-amount">
            Amount to conjure ({config.token.symbol})
            <input id="unbacked-amount" inputMode="decimal" value={unbacked} onChange={(e) => setUnbacked(e.target.value)} />
          </label>
        </div>
        <div className="actions">
          <button
            className="btn danger"
            disabled={act.busy !== null}
            onClick={() =>
              act.run("unbacked", async () => {
                const cents = toCents(unbacked);
                if (cents === null) throw new Error("Enter an amount.");
                setRefused(await demo.api.unbackedMint(cents));
              })
            }
          >
            {act.busy === "unbacked" ? "Sending to the chain…" : "Try to mint it"}
          </button>
        </div>
        {refused && (
          <div className="result blocked">
            <p>
              <Icon name="stop" size={15} />
              Refused by the contract: the supply would become{" "}
              {amount(refused.totalSupplyCents + refused.attemptedCents)} {config.token.symbol} but proof of cash is only{" "}
              {sgd(refused.attestedReservesCents)}.
              {refused.blockNumber !== null && ` The failed transaction is recorded in block ${refused.blockNumber}.`}
            </p>
            <details className="raw">
              <summary>Show contract error</summary>
              <code>{refused.revertReason}</code>
            </details>
          </div>
        )}
      </article>

      <article>
        <h3>Freeze a wallet</h3>
        <p className="hint">
          The compliance key can stop one wallet from sending or receiving, for example on a court order. Freeze a
          wallet, then try to redeem from it.
        </p>
        <div className="fields">
          <label htmlFor="freeze-wallet">
            Wallet
            <select
              id="freeze-wallet"
              value={chosen?.address ?? ""}
              onChange={(e) => setTarget(e.target.value)}
              disabled={wallets.length === 0}
            >
              {wallets.length === 0 && <option value="">No active wallet yet</option>}
              {wallets.map((w) => (
                <option key={w.address} value={w.address}>
                  {w.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="actions">
          <button
            className={`btn ${isFrozen ? "primary" : "danger"}`}
            disabled={act.busy !== null || !chosen}
            onClick={() =>
              act.run("freeze", async () => {
                const address = chosen!.address;
                await (isFrozen ? demo.api.unfreeze(address) : demo.api.freeze(address));
              })
            }
          >
            <Icon name="snow" size={15} />
            {act.busy === "freeze" ? "Waiting for the block…" : isFrozen ? "Unfreeze this wallet" : "Freeze this wallet"}
          </button>
          {chosen && (
            <span className={`pill ${isFrozen ? "fail" : "done"}`}>
              <Icon name={isFrozen ? "snow" : "check"} size={13} />
              {isFrozen ? "Frozen" : "Free"}
            </span>
          )}
        </div>
      </article>

      <article>
        <h3>Stop everything</h3>
        <p className="hint">The pauser key halts every transfer, mint and burn in one transaction.</p>
        <div className="actions">
          <button
            className={`btn ${token.paused ? "primary" : "danger"}`}
            disabled={act.busy !== null}
            onClick={() => act.run("pause", async () => void (await (token.paused ? demo.api.unpause() : demo.api.pause())))}
          >
            <Icon name="pause" size={15} />
            {act.busy === "pause" ? "Waiting for the block…" : token.paused ? "Resume the coin" : "Pause the coin"}
          </button>
          <span className={`pill ${token.paused ? "fail" : "done"}`}>
            <Icon name={token.paused ? "pause" : "check"} size={13} />
            {token.paused ? "Paused" : "Running"}
          </span>
        </div>
      </article>

      <article>
        <h3>Reset the minting limit</h3>
        <p className="hint">
          The everyday minting key can only create up to a limit set by a separate master key. A stolen minting key is
          worth no more than what is left: {sgd(token.minterAllowanceCents)}.
        </p>
        <div className="fields">
          <label htmlFor="limit-amount">
            New limit (S$)
            <input id="limit-amount" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
        </div>
        <div className="actions">
          <button
            className="btn"
            disabled={act.busy !== null}
            onClick={() =>
              act.run("limit", async () => {
                const cents = toCents(limit);
                if (cents === null) throw new Error("Enter a limit.");
                await demo.api.setAllowance(cents);
              })
            }
          >
            {act.busy === "limit" ? "Waiting for the block…" : "Set limit with the master key"}
          </button>
        </div>
      </article>
    </div>
  );
}
