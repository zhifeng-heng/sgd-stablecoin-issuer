import { useState, type FormEvent } from "react";
import type { WebhookEndpoint } from "../../../../shared/api-v1";
import { clock, mask, stamp } from "../../format";
import { trackerHref, TrackerLink } from "../../router";
import { Icon } from "../../components/Glyphs";
import { Alert, CopyField, useAction } from "../../components/ui";
import { CodeHead, CodeView } from "../../components/CodeView";
import { DeliveryResult, HttpPill } from "../tracker/Panels";
import type { PartnerLoad } from "./usePartner";

const VERIFY = `// Verify a webhook from the issuer (Node). Use the raw request body, before JSON parsing.
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyVanda(rawBody, headers, secret) {
  const timestamp = headers["x-vanda-timestamp"];
  const given = String(headers["x-vanda-signature"] ?? "").replace(/^v1=/, "");
  const expected = createHmac("sha256", secret).update(\`\${timestamp}.\${rawBody}\`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300; // refuse replays older than 5 minutes
  return fresh && given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
`;

export function Hooks({ load }: { load: PartnerLoad }) {
  const { api, data, reload } = load;
  const { endpoints, deliveries, errors } = data!;
  const act = useAction();
  const [url, setUrl] = useState("");
  const [created, setCreated] = useState<{ endpoint: WebhookEndpoint; secret: string } | null>(null);
  const [reveal, setReveal] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);

  const add = (e: FormEvent) => {
    e.preventDefault();
    act.run("add", async () => {
      const value = url.trim();
      try {
        const parsed = new URL(value);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error();
      } catch {
        throw new Error("Enter a full http or https URL, for example https://example.com/webhooks/vanda.");
      }
      setCreated(await api.createEndpoint(value));
      setReveal(false);
      setUrl("");
      reload();
    });
  };

  return (
    <div className="dev-stack">
      {created && (
        <section className="once" aria-labelledby="secret-title">
          <header>
            <Icon name="eye" size={18} />
            <div>
              <h3 id="secret-title">Signing secret for {created.endpoint.url}</h3>
              <p>
                <b>Shown once.</b> Use it to check the <code>x-vanda-signature</code> header on every webhook. The issuer
                cannot show it again.
              </p>
            </div>
          </header>
          <label className="switch">
            <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
            <span>Show the secret on screen</span>
          </label>
          <dl className="cred-grid">
            <CopyField label="Signing secret" value={created.secret} display={reveal ? created.secret : mask(created.secret)} />
          </dl>
          <div className="actions">
            <button className="btn" onClick={() => setCreated(null)}>
              <Icon name="check" size={15} />I have saved it
            </button>
          </div>
        </section>
      )}

      <article className="card">
        <h3>Webhook endpoints</h3>
        <p className="hint">
          The issuer POSTs a signed JSON event to each endpoint when a wallet, mint or redemption changes, and retries
          with backoff until it gets a 2xx.
        </p>
        {act.error && <Alert text={act.error} onClose={act.clear} />}
        {errors.endpoints && <Alert text={`Endpoints could not be loaded: ${errors.endpoints}`} />}
        {endpoints.length === 0 ? (
          <p className="empty">No endpoints yet. Add one below to be told the moment something changes.</p>
        ) : (
          <ul className="endpoint-list">
            {endpoints.map((ep) => (
              <li key={ep.id}>
                <span className="mono">{ep.url}</span>
                <span className="fine">added {stamp(ep.createdAt)}</span>
                {confirm === ep.id ? (
                  <span className="actions">
                    <button
                      className="btn danger solid tiny"
                      disabled={act.busy !== null}
                      onClick={() =>
                        act.run(`del-${ep.id}`, async () => {
                          await api.deleteEndpoint(ep.id);
                          setConfirm(null);
                          reload();
                        })
                      }
                    >
                      <Icon name="trash" size={13} />
                      {act.busy === `del-${ep.id}` ? "Deleting…" : "Delete it"}
                    </button>
                    <button className="btn ghost tiny" onClick={() => setConfirm(null)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button className="btn danger tiny" onClick={() => setConfirm(ep.id)} aria-label={`Delete ${ep.url}`}>
                    <Icon name="trash" size={14} />
                    Delete
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <form className="inline-form" onSubmit={add}>
          <label>
            Endpoint URL
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/webhooks/vanda"
              className="mono-input"
              spellCheck={false}
            />
          </label>
          <button className="btn primary" type="submit" disabled={act.busy !== null || !url.trim()}>
            <Icon name="plus" size={15} />
            {act.busy === "add" ? "Adding…" : "Add endpoint"}
          </button>
        </form>
      </article>

      <article className="card">
        <h3>Deliveries</h3>
        {errors.deliveries && <Alert text={`Deliveries could not be loaded: ${errors.deliveries}`} />}
        {deliveries.length === 0 ? (
          <p className="empty">No deliveries yet. Each webhook the issuer sends you is listed here with its result.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Event</th>
                  <th scope="col">Endpoint</th>
                  <th scope="col" className="num">
                    Attempts
                  </th>
                  <th scope="col">Last try</th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <th scope="row" className="mono">
                      {d.eventType}
                    </th>
                    <td className="mono">{d.endpointHost}</td>
                    <td className="num">{d.attempts}</td>
                    <td>{d.lastAttemptAt ? clock(d.lastAttemptAt) : "—"}</td>
                    <td>
                      <DeliveryResult d={d} />
                      {(d.lastStatusCode !== null || d.lastError) && (
                        <small className="cell-note">
                          {d.lastStatusCode !== null ? `HTTP ${d.lastStatusCode}` : "No response"}
                          {d.lastError ? ` · ${d.lastError}` : ""}
                        </small>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </article>

      <article className="card">
        <h3>Checking the signature</h3>
        <p className="hint">
          Each webhook carries <code>x-vanda-event-id</code>, <code>x-vanda-timestamp</code> and{" "}
          <code>x-vanda-signature: v1=&lt;hex HMAC-SHA256 of "timestamp.body"&gt;</code>, made with the endpoint's secret.
        </p>
        <CodeView
          code={VERIFY}
          lang="js"
          label="Checking a webhook's signature, in Node.js"
          head={<CodeHead file="verify.mjs" lang="js" icon="shield" code={VERIFY} canDownload />}
        />
      </article>
    </div>
  );
}

export function Requests({ load }: { load: PartnerLoad }) {
  const { requests: all, mints, redemptions, errors } = load.data!;
  // Reads (including this page's own refreshes) can bury the calls that changed something.
  const [reads, setReads] = useState(false);
  const requests = reads ? all : all.filter((q) => q.method !== "GET");
  const hidden = all.length - requests.length;
  const trackerOf = (flowId: string | null) => {
    if (!flowId) return null;
    const url = mints.find((m) => m.id === flowId)?.trackingUrl ?? redemptions.find((r) => r.id === flowId)?.trackingUrl;
    return url ? trackerHref(url) : null;
  };

  return (
    <article className="card">
      <header className="section-head row">
        <div>
          <h3>Your API calls</h3>
          <p className="hint">
            Every call made with your key, newest first, as the issuer recorded it. Secrets in bodies are shortened.
            {!reads && hidden > 0 && ` ${hidden} ${hidden === 1 ? "read" : "reads"} (GET) hidden, including this page's own.`}
          </p>
        </div>
        <label className="switch">
          <input type="checkbox" checked={reads} onChange={(e) => setReads(e.target.checked)} />
          <span>Show reads (GET)</span>
        </label>
      </header>
      {errors.requests && <Alert text={`The request log could not be loaded: ${errors.requests}`} />}
      {requests.length === 0 ? (
        <p className="empty">
          {all.length === 0
            ? "No calls yet. Each one you make appears here with its status and timing."
            : "No calls that changed anything yet. Turn on reads to see the GETs."}
        </p>
      ) : (
        <ol className="req-list">
          {requests.map((q) => {
            const tracker = trackerOf(q.flowId);
            return (
              <li key={q.id}>
                <details>
                  <summary>
                    <time dateTime={q.at}>{clock(q.at)}</time>
                    <span className="http-method">{q.method}</span>
                    <code>{q.path}</code>
                    <HttpPill code={q.statusCode} />
                    <span className="fine">{q.durationMs} ms</span>
                  </summary>
                  <dl className="facts">
                    <div>
                      <dt>When</dt>
                      <dd>{stamp(q.at)}</dd>
                    </div>
                    {q.idempotencyKey && (
                      <div>
                        <dt>Idempotency-Key</dt>
                        <dd className="mono">{q.idempotencyKey}</dd>
                      </div>
                    )}
                    {q.errorCode && (
                      <div>
                        <dt>Error code</dt>
                        <dd className="mono">{q.errorCode}</dd>
                      </div>
                    )}
                    {tracker && (
                      <div>
                        <dt>Flow</dt>
                        <dd>
                          <TrackerLink to={tracker} className="inline-link">
                            Open its tracker <Icon name="link" size={13} />
                          </TrackerLink>
                        </dd>
                      </div>
                    )}
                  </dl>
                  {q.body !== null && q.body !== undefined && (
                    <pre className="http-body" tabIndex={0}>
                      <code>{JSON.stringify(q.body, null, 2)}</code>
                    </pre>
                  )}
                </details>
              </li>
            );
          })}
        </ol>
      )}
    </article>
  );
}
