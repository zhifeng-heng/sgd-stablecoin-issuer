import type { ApiRequestRecord, DepositInstructions, WebhookDelivery } from "../../../../shared/api-v1";
import { ISSUER_URL } from "../../api";
import { clock, plainAmount, sgd, stamp, stopwatch } from "../../format";
import { Icon } from "../../components/Glyphs";
import { CodeBlock, CopyField, Pill } from "../../components/ui";

const HTTP_WORD: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No content",
  400: "Bad request",
  401: "Unauthorised",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  422: "Unprocessable",
  429: "Too many requests",
  500: "Server error",
  502: "Bad gateway",
  503: "Unavailable",
};

export const httpWord = (code: number) => `${code} ${HTTP_WORD[code] ?? ""}`.trim();

export function HttpPill({ code }: { code: number }) {
  return <Pill tone={code < 400 ? "done" : "fail"} word={httpWord(code)} />;
}

/* ───────────── The partner's original request ───────────── */

export function RequestCard({ request }: { request: ApiRequestRecord | null }) {
  if (!request) {
    return (
      <article className="card http">
        <h3>The request that started it</h3>
        <p className="empty">
          This flow did not start with a partner API call. Money sent to a partner's standing deposit number starts an
          issuance by itself.
        </p>
      </article>
    );
  }
  return (
    <article className="card http">
      <h3>The request that started it</h3>
      <div className="http-line">
        <span className="http-method">{request.method}</span>
        <code className="http-path">
          {ISSUER_URL}
          {request.path}
        </code>
        <HttpPill code={request.statusCode} />
      </div>
      <dl className="facts">
        <div>
          <dt>Received</dt>
          <dd>{stamp(request.at)}</dd>
        </div>
        <div>
          <dt>Answered in</dt>
          <dd>{request.durationMs} ms</dd>
        </div>
        {request.idempotencyKey && (
          <div>
            <dt>Idempotency-Key</dt>
            <dd className="mono">{request.idempotencyKey}</dd>
          </div>
        )}
        {request.errorCode && (
          <div>
            <dt>Error code</dt>
            <dd className="mono">{request.errorCode}</dd>
          </div>
        )}
      </dl>
      {request.body !== null && request.body !== undefined && (
        <pre className="http-body" tabIndex={0}>
          <code>{JSON.stringify(request.body, null, 2)}</code>
        </pre>
      )}
    </article>
  );
}

/* ───────────── Webhook deliveries ───────────── */

export function DeliveryResult({ d }: { d: WebhookDelivery }) {
  if (d.deliveredAt) return <Pill tone="done" word={`Delivered ${clock(d.deliveredAt)}`} />;
  if (d.nextAttemptAt) return <Pill tone="wait" word={`Retrying ${clock(d.nextAttemptAt)}`} />;
  return <Pill tone="fail" word="Gave up" />;
}

export function Webhooks({ list, title = "Webhooks sent to the partner" }: { list: WebhookDelivery[]; title?: string }) {
  return (
    <article className="card">
      <h3>{title}</h3>
      {list.length === 0 ? (
        <p className="empty">
          None for this flow. Signed webhooks appear here when the partner has registered an endpoint.
        </p>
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
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {list.map((d) => (
                <tr key={d.id}>
                  <th scope="row" className="mono">
                    {d.eventType}
                  </th>
                  <td className="mono">{d.endpointHost}</td>
                  <td className="num">{d.attempts}</td>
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
  );
}

/* ───────────── How to pay, while the issuer waits for money ───────────── */

export function transferCurl(d: DepositInstructions, accountId?: string): string {
  const base = d.bankBaseUrl.replace(/\/+$/, "");
  const from = accountId ? `"${accountId}"` : `"$BANK_ACCOUNT_ID"`;
  return [
    ...(accountId
      ? ["# First set your sandbox bank secret. It was shown once with your API key:", "#   export BANK_ACCOUNT_SECRET=<secret>"]
      : [
          "# First set your sandbox bank login. It was shown once with your API key:",
          "#   export BANK_ACCOUNT_ID=<account id>",
          "#   export BANK_ACCOUNT_SECRET=<secret>",
        ]),
    "",
    `curl -sS -X POST '${base}/transfers' \\`,
    `  -H 'content-type: application/json' \\`,
    `  -H "x-account-secret: $BANK_ACCOUNT_SECRET" \\`,
    `  --data @- <<JSON`,
    `{`,
    `  "fromAccountId": ${from},`,
    `  "toVirtualAccountNumber": "${d.virtualAccountNumber}",`,
    `  "amountCents": ${d.amountCents},`,
    `  "reference": "${d.reference}"`,
    `}`,
    `JSON`,
  ].join("\n");
}

export function DepositPanel({ d, now }: { d: DepositInstructions; now: number }) {
  const left = Date.parse(d.expiresAt) - now;
  return (
    <section className="card deposit" aria-labelledby="deposit-title">
      <header className="deposit-head">
        <span className="deposit-icon" aria-hidden="true">
          <Icon name="bank" size={22} />
        </span>
        <div>
          <h2 id="deposit-title">Send the money to start</h2>
          <p className="hint">
            Nothing is created until this exact amount reaches the trust account with this reference. The line moves on
            the moment the bank's signed notice arrives.
          </p>
        </div>
        {left > 0 ? (
          <Pill tone="wait" word={`Expires in ${stopwatch(left)}`} />
        ) : (
          <Pill tone="fail" word={`Past its expiry, ${clock(d.expiresAt)}`} />
        )}
      </header>
      <dl className="deposit-grid">
        <CopyField label="Bank" value={d.bankName} />
        <CopyField label="Virtual account number" value={d.virtualAccountNumber} big />
        <CopyField label="Payment reference" value={d.reference} big />
        <CopyField label="Amount" value={plainAmount(d.amountCents)} display={sgd(d.amountCents)} big />
      </dl>
      <CodeBlock
        title="Or send it by API from your sandbox bank account"
        code={transferCurl(d)}
        note={
          <>
            Uses the sandbox bank's transfer API at <code>{d.bankBaseUrl}</code>. Set your bank account id and secret
            first; they came with your API key.
          </>
        }
      />
    </section>
  );
}
