import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SanctionsEntry, SanctionsPage } from "../../../shared/types";
import { errorText, publicApi } from "../api";
import { Icon, type GlyphName } from "./Glyphs";

/*
 * The sanctions list itself, to look through: every person, company, vessel and aircraft on the
 * U.S. Treasury's OFAC SDN list that this issuer screens against, with the crypto addresses OFAC lists
 * for them. The same copy the issuer loaded, so what you find here is exactly what screening checks.
 */

const OFAC_SEARCH = "https://sanctionssearch.ofac.treas.gov/";
const PAGE = 40;

const TYPE: Record<SanctionsEntry["type"], [string, GlyphName]> = {
  individual: ["Person", "user"],
  entity: ["Company or group", "bank"],
  vessel: ["Vessel", "cube"],
  aircraft: ["Aircraft", "cube"],
};

/** A wallet address shortened in the middle, whole on hover. */
const middle = (address: string) => (address.length > 20 ? `${address.slice(0, 10)}…${address.slice(-6)}` : address);

/** Opens the list browser; `query` starts it searched, e.g. on a listed wallet's address. */
export function SanctionsListLink({ children, query = "", className = "list-link" }: { children: ReactNode; query?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        {children}
      </button>
      {/* On <body>, so the page it opens from (a card, a heading) lends it none of its styles. */}
      {open && createPortal(<SanctionsBrowser initialQuery={query} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function SanctionsBrowser({ initialQuery, onClose }: { initialQuery: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState(initialQuery);
  const [crypto, setCrypto] = useState(false);
  const [page, setPage] = useState<SanctionsPage | null>(null);
  const [entries, setEntries] = useState<SanctionsEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  // Searching as you type, a moment after the last key.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setBusy(true);
      publicApi
        .sanctionsList({ q: q.trim(), crypto, limit: PAGE })
        .then((next) => {
          if (cancelled) return;
          setPage(next);
          setEntries(next.entries);
          setError(null);
        })
        .catch((e) => !cancelled && setError(errorText(e)))
        .finally(() => !cancelled && setBusy(false));
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [q, crypto]);

  const more = () => {
    if (!page) return;
    setBusy(true);
    publicApi
      .sanctionsList({ q: q.trim(), crypto, offset: entries.length, limit: PAGE })
      .then((next) => {
        setPage(next);
        setEntries((prev) => [...prev, ...next.entries]);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };

  const info = page?.list;
  const fetched = info?.fetchedAt
    ? new Date(info.fetchedAt).toLocaleString("en-SG", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
    : null;

  return (
    <dialog
      ref={dialog}
      className="sdn-dialog"
      aria-labelledby="sdn-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current?.close(); // a click on the backdrop
      }}
    >
      <header className="sdn-head">
        <span className="sdn-icon" aria-hidden="true">
          <Icon name="shield" size={18} />
        </span>
        <div>
          <h2 id="sdn-title">The {info?.source ?? "OFAC SDN"} sanctions list</h2>
          <p>
            Published by the U.S. Treasury. Every new partner's name and wallet is checked against this exact copy before it can hold a coin.
          </p>
        </div>
        <button type="button" className="btn ghost small sdn-close" onClick={() => dialog.current?.close()} aria-label="Close">
          <Icon name="cross" size={15} />
        </button>
      </header>

      {info && (
        <dl className="sdn-facts">
          <div>
            <dt>On the list</dt>
            <dd>{info.entryCount.toLocaleString("en-SG")}</dd>
          </div>
          <div>
            <dt>With crypto addresses</dt>
            <dd>{page!.withCrypto.toLocaleString("en-SG")}</dd>
          </div>
          <div data-tip="0x addresses, the kind that could hold this coin. Wallet screening checks every new wallet against these." data-tip-wide="">
            <dt>Ethereum-style wallets</dt>
            <dd>{info.cryptoAddressCount.toLocaleString("en-SG")}</dd>
          </div>
          <div>
            <dt>Downloaded</dt>
            <dd>{fetched ?? "not yet"}</dd>
          </div>
        </dl>
      )}

      <div className="sdn-search">
        <label className="sdn-query">
          <span className="sr-only">Search the list</span>
          <Icon name="eye" size={15} />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="A name, an alias or a wallet address"
            autoFocus
            spellCheck={false}
          />
        </label>
        <button type="button" className={`sdn-filter${crypto ? " on" : ""}`} aria-pressed={crypto} onClick={() => setCrypto((v) => !v)}>
          <Icon name="wallet" size={14} />
          Only those with crypto addresses
        </button>
      </div>

      <div className="sdn-count">
      <p aria-live="polite">
        {error
          ? error
          : page
            ? page.total === 0
              ? `Nothing on the list matches “${q.trim()}”.`
              : `${page.total.toLocaleString("en-SG")} ${page.total === 1 ? "entry" : "entries"}${q.trim() ? ` matching “${q.trim()}”` : ""}, A to Z. Showing ${entries.length.toLocaleString("en-SG")}.`
            : "Loading the list…"}
      </p>
        <span className="sdn-legend">
          <i aria-hidden="true" /> Ethereum-style address: the kind screening checks
        </span>
      </div>

      <ol className={`sdn-list${busy ? " busy" : ""}`}>
        {entries.map((e) => (
          <li key={e.id}>
            <div className="sdn-who">
              <b>{e.name}</b>
              <span className="sdn-type">
                <Icon name={TYPE[e.type][1]} size={12} />
                {TYPE[e.type][0]}
              </span>
            </div>
            {e.aliases.length > 0 && (
              <p className="sdn-aliases">
                Also known as {e.aliases.join(" · ")}
                {e.aliasCount > e.aliases.length && ` and ${e.aliasCount - e.aliases.length} more`}
              </p>
            )}
            <p className="sdn-meta">
              <span>Programme {e.program || "none given"}</span>
              <span>OFAC entry {e.id}</span>
            </p>
            {e.wallets.length > 0 && (
              <ul className="sdn-wallets">
                {e.wallets.map((w) => (
                  <li key={w.address} className={/^0x[0-9a-fA-F]{40}$/.test(w.address) ? "evm" : ""}>
                    <span className="sdn-symbol">{w.symbol}</span>
                    <span className="mono" title={w.address}>
                      {middle(w.address)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>

      <footer className="sdn-foot">
        {page && entries.length < page.total && (
          <button type="button" className="btn small" onClick={more} disabled={busy}>
            {busy ? "Loading…" : `Show ${Math.min(PAGE, page.total - entries.length)} more`}
          </button>
        )}
        <span className="sdn-source">
          Source:{" "}
          <a href={OFAC_SEARCH} target="_blank" rel="noreferrer">
            OFAC's own search
          </a>
          {info?.url && (
            <>
              {" · "}
              <a href={info.url} target="_blank" rel="noreferrer">
                the file this copy came from
              </a>
            </>
          )}
        </span>
      </footer>
    </dialog>
  );
}
