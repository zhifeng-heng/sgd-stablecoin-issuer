import { useEffect } from "react";
import { publicApi } from "../api";
import { sgdShort } from "../format";
import { Link } from "../router";
import { usePublicConfig } from "../useFlow";
import { Icon, Orchid, type GlyphName } from "../components/Glyphs";
import { Nav } from "../components/Nav";

const BEHIND: { icon: GlyphName; label: string }[] = [
  { icon: "bank", label: "Your bank" },
  { icon: "vault", label: "Trust account" },
  { icon: "shield", label: "Checks" },
  { icon: "keys", label: "Approval" },
  { icon: "cube", label: "Blockchain" },
  { icon: "wallet", label: "Your wallet" },
];

/** The public front door: what this is and what a prospective customer does to try it. No key needed. */
export function StartPage() {
  const { config } = usePublicConfig();
  const coin = config?.brand.coinName ?? "Vanda";
  const autoMax = config?.policy.autoApproveMaxCents ?? null;

  useEffect(() => {
    document.title = `Try ${coin}`;
  }, [coin]);

  return (
    <div className="app">
      <Nav />
      <main className="start">
        <section className="start-hero">
          <Orchid size={52} />
          <h1>Try {coin} in 10 minutes</h1>
          <p className="lead">
            {coin} is a Singapore-dollar stablecoin sandbox. Turn test dollars into coins and back, and watch every step
            live. Test money only.
          </p>
        </section>

        <ol className="start-steps">
          <li className="card start-step">
            <span className="start-no" aria-hidden="true">
              1
            </span>
            <h2>Get your invitation</h2>
            <p>
              The {coin} team sends you an email with your portal link, your API key and a login for a test bank
              account.
            </p>
          </li>
          <li className="card start-step">
            <span className="start-no" aria-hidden="true">
              2
            </span>
            <h2>Open the developer portal and press the five buttons in Try it</h2>
            <p>No coding needed. Make a test wallet, ask for coins, send the money from your test bank, watch it, get cash back.</p>
            <div className="actions">
              <Link className="btn primary" href="/developers">
                Open the developer portal <Icon name="arrow" size={14} />
              </Link>
            </div>
          </li>
          <li className="card start-step">
            <span className="start-no" aria-hidden="true">
              3
            </span>
            <h2>Watch it live</h2>
            <p>
              The tracker shows each step as it happens.{" "}
              {autoMax
                ? `Amounts above ${sgdShort(autoMax)} wait for a ${coin} officer, so book a time with us for those.`
                : `Larger amounts wait for a ${coin} officer, so book a time with us for those.`}
            </p>
          </li>
        </ol>

        <section className="card behind" aria-labelledby="behind-title">
          <header className="behind-head">
            <h2 id="behind-title">What happens behind the scenes</h2>
            <span className="pill">Illustration</span>
          </header>
          <ol className="behind-strip">
            {BEHIND.map((b, i) => (
              <li key={b.label}>
                <span className="behind-node" aria-hidden="true">
                  <Icon name={b.icon} size={20} />
                </span>
                <span>{b.label}</span>
                {i < BEHIND.length - 1 && (
                  <span className="behind-arrow" aria-hidden="true">
                    <Icon name="arrow" size={16} />
                  </span>
                )}
              </li>
            ))}
          </ol>
          <p className="fine">
            The order every issuance follows. Cash back runs the other way. The live tracker shows the real steps of each
            of your requests, with times and proofs.
          </p>
        </section>

        <section className="start-two">
          <article className="card">
            <h2>For engineers</h2>
            <ul className="facts-list">
              <li>
                <Icon name="keys" size={16} />
                <span>
                  Your API key goes in an <code>Authorization: Bearer</code> header.
                </span>
              </li>
              <li>
                <Icon name="bell" size={16} />
                <span>Webhooks are signed, so you can check each one came from us.</span>
              </li>
              <li>
                <Icon name="check" size={16} />
                <span>
                  Writes accept an <code>Idempotency-Key</code>, so a retried call never runs twice.
                </span>
              </li>
            </ul>
            <div className="actions">
              <a className="btn" href={publicApi.docsUrl} target="_blank" rel="noreferrer">
                API reference <Icon name="link" size={14} />
              </a>
              <Link className="btn ghost" href="/developers?tab=quickstart">
                Quickstart <Icon name="arrow" size={14} />
              </Link>
            </div>
          </article>
          <article className="card">
            <h2>Questions?</h2>
            <p>Contact your {coin} representative.</p>
          </article>
        </section>
      </main>
    </div>
  );
}
