import type { Demo } from "../useDemo";
import { amount, clock, sgd, short } from "../format";
import { Icon } from "./Glyphs";
import { Prose } from "./ui";

/** `keys`: list the one-key-per-duty addresses too (the guided demo does; the console has a Keys tab). */
export function Books({ demo, keys = true }: { demo: Demo; keys?: boolean }) {
  const state = demo.state!;
  const { recon, ledger, holders, config } = state;
  const nameOf = (customerId: string | null) =>
    customerId ? (state.customers.find((c) => c.id === customerId)?.legalName ?? "Partner") : "";
  const roleOf = (address: string) => {
    const hit = Object.entries(config.roles).find(([, a]) => a.toLowerCase() === address.toLowerCase());
    return hit ? `Issuer ${hit[0]} key` : "";
  };

  return (
    <section className="books" aria-label="The books">
      <header className="section-head">
        <h2>The books</h2>
        <p>Three records kept by three different systems. An auditor compares them. So does this page, on every change.</p>
      </header>

      <div className="books-grid">
        <article className="card">
          <h3>Three-way check</h3>
          <table>
            <tbody>
              <tr>
                <th scope="row">
                  The bank says
                  <small>trust account balance, read from the bank</small>
                </th>
                <td className="cash">{sgd(recon.bankReserveCents)}</td>
              </tr>
              <tr>
                <th scope="row">
                  Our books say
                  <small>coins owed to holders, from the ledger</small>
                </th>
                <td className="num">{sgd(recon.ledgerLiabilityCents)}</td>
              </tr>
              <tr>
                <th scope="row">
                  The blockchain says
                  <small>total supply at block {recon.blockNumber}</small>
                </th>
                <td className="coin">
                  {amount(recon.onchainSupplyCents)} {config.token.symbol}
                </td>
              </tr>
              <tr>
                <th scope="row">
                  In transit
                  <small>cash received or owed while a request is mid-way</small>
                </th>
                <td className="num">{sgd(recon.pendingMintCents + recon.pendingPayoutCents)}</td>
              </tr>
            </tbody>
          </table>
          <p className={`verdict ${recon.status}`}>
            <Icon name={recon.status === "balanced" ? "check" : "stop"} size={15} />
            {recon.status === "balanced" ? "They agree." : "They do not agree."} {recon.note} Checked {clock(recon.checkedAt)}.
          </p>
        </article>

        <article className="card">
          <h3>Ledger</h3>
          <table>
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col" className="num">
                  Balance
                </th>
              </tr>
            </thead>
            <tbody>
              {ledger.accounts.map((a) => (
                <tr key={a.code}>
                  <th scope="row">
                    {a.name}
                    <small>{a.type === "asset" ? "what we hold" : "what we owe"}</small>
                  </th>
                  <td className="num">{sgd(a.balanceCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {ledger.entries.length > 0 && (
            <ol className="entries">
              {ledger.entries.slice(0, 5).map((e) => (
                <li key={e.id}>
                  <span className="entry-head">
                    <time dateTime={e.at}>{clock(e.at)}</time> <Prose text={e.description} />
                  </span>
                  {e.lines.map((l, i) => (
                    <span key={i} className="entry-line">
                      <span>
                        {l.debitCents > 0 ? "Dr" : "Cr"} {l.accountName}
                      </span>
                      <b>{sgd(l.debitCents > 0 ? l.debitCents : l.creditCents)}</b>
                    </span>
                  ))}
                </li>
              ))}
            </ol>
          )}
        </article>

        <article className="card">
          <h3>Who holds {config.token.symbol}</h3>
          {holders.filter((h) => h.balanceCents > 0 || h.frozen).length === 0 ? (
            <p className="empty">No one yet. Holders appear here from the blockchain's own transfer records.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Wallet</th>
                  <th scope="col">Owner</th>
                  <th scope="col" className="num">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {holders
                  .filter((h) => h.balanceCents > 0 || h.frozen)
                  .map((h) => (
                    <tr key={h.address}>
                      <th scope="row" className="mono">
                        {short(h.address)}
                        {h.frozen && <span className="chip warn">frozen</span>}
                      </th>
                      <td>{nameOf(h.customerId) || roleOf(h.address) || "Unknown to the issuer"}</td>
                      <td className="num">{amount(h.balanceCents)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
          {keys && (
            <>
              <h3 className="sub">One key per duty</h3>
              <ul className="roles">
                {Object.entries(config.roles).map(([role, address]) => (
                  <li key={role}>
                    <span>{role}</span>
                    <code>{short(address)}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
        </article>
      </div>
    </section>
  );
}
