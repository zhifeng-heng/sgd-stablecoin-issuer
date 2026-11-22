/**
 * Webhook delivery from the persisted outbox.
 * A row is written in the same database transaction as the credit it reports; this worker
 * delivers it and keeps retrying with exponential backoff until the receiver answers 2xx.
 *
 * Signature: HMAC-SHA256 over `${timestamp}.${rawBody}` with the shared secret, hex encoded.
 * Headers:   x-bank-timestamp (unix seconds), x-bank-signature ("sha256=<hex>"), x-bank-event-id.
 * Each attempt is signed afresh, so a captured request goes stale with its timestamp.
 */
import crypto from "node:crypto";
import type { Db } from "./db.ts";
import { toInt } from "./db.ts";
import type { BankConfig } from "./config.ts";

interface OutboxRow {
  id: string;
  url: string;
  payload: string;
  attempts: unknown;
}

export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export class WebhookDispatcher {
  private running = false;
  private rerun = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly config: BankConfig,
    private readonly log: { info: (msg: string) => void; warn: (msg: string) => void },
  ) {}

  start(): void {
    this.timer = setInterval(() => this.kick(), this.config.webhook.pollMs);
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Deliver whatever is due now. Safe to call at any time. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    void this.drain()
      .catch((error) => this.log.warn(`webhook worker error: ${(error as Error).message}`))
      .finally(() => {
        this.running = false;
        if (this.rerun) {
          this.rerun = false;
          this.kick();
        }
      });
  }

  private async drain(): Promise<void> {
    for (;;) {
      const due = await this.db.query<OutboxRow>(
        `SELECT id, url, payload, attempts FROM webhook_outbox
          WHERE delivered_at IS NULL AND next_attempt_at <= now()
          ORDER BY seq LIMIT 20`,
      );
      if (due.rows.length === 0) return;
      for (const row of due.rows) await this.deliver(row);
    }
  }

  private async deliver(row: OutboxRow): Promise<void> {
    const attempt = toInt(row.attempts) + 1;
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signWebhook(this.config.webhookSecret, timestamp, row.payload);

    let status: number | null = null;
    let failure: string | null = null;
    try {
      const response = await fetch(row.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bank-event-id": row.id,
          "x-bank-timestamp": String(timestamp),
          "x-bank-signature": `sha256=${signature}`,
          "x-bank-delivery-attempt": String(attempt),
        },
        body: row.payload,
        signal: AbortSignal.timeout(this.config.webhook.timeoutMs),
      });
      status = response.status;
      if (!response.ok) failure = `receiver answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`;
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      failure = `${(error as Error).message}${cause?.code ? ` (${cause.code})` : ""}`;
    }

    if (failure === null) {
      await this.db.query(
        "UPDATE webhook_outbox SET delivered_at = now(), attempts = $2, last_status = $3, last_error = NULL WHERE id = $1",
        [row.id, attempt, status],
      );
      this.log.info(`webhook ${row.id} delivered to ${row.url} (attempt ${attempt})`);
      return;
    }

    const backoffMs = Math.min(this.config.webhook.maxBackoffMs, this.config.webhook.baseBackoffMs * 2 ** (attempt - 1));
    await this.db.query(
      `UPDATE webhook_outbox
          SET attempts = $2, last_status = $3, last_error = $4,
              next_attempt_at = now() + ($5::double precision * interval '1 millisecond')
        WHERE id = $1`,
      [row.id, attempt, status, failure, backoffMs],
    );
    this.log.warn(`webhook ${row.id} attempt ${attempt} failed (${failure}); retrying in ${backoffMs} ms`);
  }
}
