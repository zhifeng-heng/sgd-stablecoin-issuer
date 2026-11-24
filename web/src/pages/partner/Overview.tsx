import type { Partner } from "../../../../shared/api-v1";
import { amount, sgd, short, stamp } from "../../format";
import { trackerHref, TrackerLink } from "../../router";
import { Icon } from "../../components/Glyphs";
import { Alert, CopyButton, InfoTip, Pill, StatusPill, WalletPill } from "../../components/ui";
import type { PartnerData } from "./usePartner";

/** The partner's two bank details, named and explained the same way wherever they appear. */
export function PayInLabel() {
  return (
    <>
      Pay in to
      <InfoTip about="the pay-in number">
        Vanda's bank account number for your payments, and yours alone. Send Singapore dollars here from your bank and
        the same amount of coins goes to your first wallet. Everyone's money lands in Vanda's one trust account; this
        number is how Vanda knows it came from you.
      </InfoTip>
    </>
  );
}

export function OwnBankLabel() {
  return (
    <>
      Your bank account
      <InfoTip about="your bank account">
        Your own account at the sandbox bank, holding test dollars. You pay in from it, and when you cash out coins the
        dollars come back here. In real life this is your existing account at any bank.
      </InfoTip>
    </>
  );
}

export function PartnerCard({ partner }: { partner: Partner }) {
  return (
    <article className="card partner-card">
      <header>
        <div>
          <h2>{partner.name}</h2>
          <p className="mono">
            {partner.id} <CopyButton text={partner.id} what="partner id" label="" />
          </p>
        </div>
        <WalletPill status={partner.status} />
      </header>
      <dl className="facts">
        <div>
          <dt>Country</dt>
          <dd>{partner.country}</dd>
        </div>
        <div>
          <dt>Bank</dt>
          <dd>{partner.bank.bankName}</dd>
        </div>
        <div>
          <dt>
            <PayInLabel />
          </dt>
          <dd className="mono">{partner.bank.standingVirtualAccountNumber ?? "none"}</dd>
        </div>
        <div>
          <dt>
            <OwnBankLabel />
          </dt>
          <dd className="mono">{partner.bank.accountId}</dd>
        </div>
        <div>
          <dt>Most coins you may hold</dt>
          <dd>{sgd(partner.limits.maxOutstandingCents)}</dd>
        </div>
        <div>
          <dt>Mints and redemptions per day</dt>
          <dd>{partner.limits.maxFlowsPerDay}</dd>
        </div>
        <div>
          <dt>Partner since</dt>
          <dd>{stamp(partner.createdAt)}</dd>
        </div>
      </dl>
    </article>
  );
}

export function Overview({ data, symbol }: { data: PartnerData; symbol: string }) {
  const { partner, balances, mints, redemptions, errors } = data;
  const balanceOf = (address: string) => balances.find((b) => b.address.toLowerCase() === address.toLowerCase());

  return (
    <div className="dev-stack">
      <article className="card">
        <h3>Wallets</h3>
        {errors.balances && <Alert text={`Balances could not be read: ${errors.balances}`} />}
        {partner.wallets.length === 0 ? (
          <p className="empty">
            No wallets yet. Register one with <code>POST /v1/wallets</code> (see Quickstart) or create a test wallet under
            Try it.
          </p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Address</th>
                  <th scope="col">Label</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">
                    Balance, read from the chain
                  </th>
                </tr>
              </thead>
              <tbody>
                {partner.wallets.map((w) => {
                  const b = balanceOf(w.address);
                  return (
                    <tr key={w.address}>
                      <th scope="row" className="mono">
                        {short(w.address, 6)} <CopyButton text={w.address} what="wallet address" label="" />
                      </th>
                      <td>{w.label ?? "—"}</td>
                      <td>
                        <WalletPill status={w.status} />
                        {b?.frozen && <Pill tone="fail" icon="snow" word="Frozen" />}
                      </td>
                      <td className="num coin">{b ? `${amount(b.balanceCents)} ${symbol}` : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </article>

      <article className="card">
        <h3>Mints</h3>
        {errors.mints && <Alert text={`Mints could not be loaded: ${errors.mints}`} />}
        {mints.length === 0 ? (
          <p className="empty">No mints yet. Each one you create appears here with its live tracker.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Created</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Reference</th>
                  <th scope="col">Wallet</th>
                  <th scope="col">Tracker</th>
                </tr>
              </thead>
              <tbody>
                {mints.map((m) => (
                  <tr key={m.id}>
                    <th scope="row">{stamp(m.createdAt)}</th>
                    <td className="num cash">{sgd(m.requestedAmountCents ?? m.amountCents)}</td>
                    <td>
                      <StatusPill kind="mint" status={m.status} />
                    </td>
                    <td className="mono">{m.reference ?? "—"}</td>
                    <td className="mono">{short(m.walletAddress)}</td>
                    <td>
                      <TrackerLink to={trackerHref(m.trackingUrl)} className="inline-link">
                        Open <Icon name="link" size={13} />
                      </TrackerLink>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </article>

      <article className="card">
        <h3>Redemptions</h3>
        {errors.redemptions && <Alert text={`Redemptions could not be loaded: ${errors.redemptions}`} />}
        {redemptions.length === 0 ? (
          <p className="empty">No redemptions yet. Sign a permit and call <code>POST /v1/redemptions</code> to swap coins back into cash.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Created</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Wallet</th>
                  <th scope="col">Tracker</th>
                </tr>
              </thead>
              <tbody>
                {redemptions.map((r) => (
                  <tr key={r.id}>
                    <th scope="row">{stamp(r.createdAt)}</th>
                    <td className="num coin">
                      {amount(r.amountCents)} {symbol}
                    </td>
                    <td>
                      <StatusPill kind="redemption" status={r.status} />
                    </td>
                    <td className="mono">{short(r.walletAddress)}</td>
                    <td>
                      <TrackerLink to={trackerHref(r.trackingUrl)} className="inline-link">
                        Open <Icon name="link" size={13} />
                      </TrackerLink>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </article>
    </div>
  );
}
