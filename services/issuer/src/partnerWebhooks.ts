/**
 * Signed webhooks to partners, from a persisted outbox.
 *
 * When an event that a partner cares about is written, one delivery row per endpoint of that partner is
 * written in the same database transaction (bus hook), so a committed state change always has its
 * webhooks queued and a rolled-back one never does. A worker then POSTs each row and retries with
 * backoff (1 s doubling to 60 s, at most 12 attempts) until the endpoint answers 2xx.
 *
 * Headers: x-vanda-event-id, x-vanda-timestamp (unix seconds),
 *          x-vanda-signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}" with the endpoint secret>.
 * Each attempt is signed afresh. Redirects are not followed. Targets that resolve to private,
 * loopback or link-local addresses are refused unless ALLOW_PRIVATE_WEBHOOKS=1 (netguard.ts).
 */
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { MintView, PartnerWallet, WebhookDelivery, WebhookEndpoint, WebhookEventType, WebhookPayload } from "../../../shared/api-v1.ts";
import type { DemoEvent, Redemption } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import type { Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";
import { HttpError, errorMessage } from "./errors.ts";
import type { EventMeta, UnitOfWork } from "./events.ts";
import { UnsafeTargetError, assertPublicHost, guardedLookup, isPrivateAddress } from "./netguard.ts";
import { newId } from "./util.ts";

const WEBHOOK_TYPE: Partial<Record<DemoEvent["type"], WebhookEventType>> = {
  "wallet.activated": "wallet.activated",
  "wallet.blocked": "wallet.blocked",
  "mint.created": "mint.created",
  "bank.deposit.received": "mint.funds_received",
  "mint.awaiting_approval": "mint.awaiting_approval",
  "mint.completed": "mint.completed",
  "mint.rejected": "mint.rejected",
  "mint.failed": "mint.failed",
  "mint.expired": "mint.expired",
  "redeem.requested": "redemption.created",
  "redeem.awaiting_approval": "redemption.awaiting_approval",
  "redeem.completed": "redemption.completed",
  "redeem.rejected": "redemption.rejected",
  "redeem.failed": "redemption.failed",
};

const MAX_ENDPOINTS_PER_PARTNER = 5;

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  customer_id: string;
  event_type: WebhookEventType;
  event_id: string;
  flow_id: string | null;
  payload: string;
  attempts: unknown;
  next_attempt_at: unknown;
  last_attempt_at: unknown;
  last_status: number | null;
  last_error: string | null;
  delivered_at: unknown;
  url: string;
  secret?: string;
  deleted_at?: unknown;
}

const DELIVERY_COLUMNS =
  "d.id, d.endpoint_id, d.customer_id, d.event_type, d.event_id, d.flow_id, d.payload, d.attempts, d.next_attempt_at, d.last_attempt_at, d.last_status, d.last_error, d.delivered_at, e.url";
const optIso = (value: unknown) => (value === null || value === undefined ? null : toIso(value));

function toDelivery(row: DeliveryRow): WebhookDelivery {
  let host = row.url;
  try {
    host = new URL(row.url).host;
  } catch {
    // keep the raw value
  }
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    endpointHost: host,
    eventType: row.event_type,
    flowId: row.flow_id,
    attempts: toInt(row.attempts),
    lastStatusCode: row.last_status,
    lastError: row.last_error,
    lastAttemptAt: optIso(row.last_attempt_at),
    deliveredAt: optIso(row.delivered_at),
    nextAttemptAt: optIso(row.next_attempt_at),
  };
}

export function signPayload(secret: string, timestamp: number, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export interface WebhookSources {
  mintView(id: string, q: Queryable): Promise<MintView>;
  redemption(id: string, q: Queryable): Promise<Redemption>;
}

export class PartnerWebhooks {
  private running = false;
  private rerun = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly app: App,
    private readonly sources: WebhookSources,
  ) {
    app.bus.onEmit((uow, event, meta) => this.enqueue(uow, event, meta));
  }

  private get settings() {
    return this.app.config.partnerWebhooks;
  }

  /* ───────────── Endpoints ───────────── */

  async createEndpoint(customerId: string, rawUrl: string): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new HttpError(400, "invalid_request", "url is not a valid URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new HttpError(400, "invalid_request", "url must be http or https.");
    if (url.username || url.password) throw new HttpError(400, "invalid_request", "url must not carry credentials.");
    try {
      await assertPublicHost(url.hostname, this.settings.allowPrivate);
    } catch (error) {
      throw new HttpError(422, "unsafe_webhook_url", `Webhook URL refused: ${errorMessage(error)}`);
    }
    const { rows } = await this.app.db.query<{ n: unknown }>(
      "SELECT COUNT(*) AS n FROM webhook_endpoints WHERE customer_id = $1 AND deleted_at IS NULL",
      [customerId],
    );
    if (toInt(rows[0].n) >= MAX_ENDPOINTS_PER_PARTNER) {
      throw new HttpError(422, "limit_exceeded", `A partner can have at most ${MAX_ENDPOINTS_PER_PARTNER} webhook endpoints.`);
    }
    const id = newId("whe");
    const secret = `whsec_${crypto.randomBytes(24).toString("base64url")}`;
    const inserted = await this.app.db.query<{ created_at: unknown }>(
      "INSERT INTO webhook_endpoints (id, customer_id, url, secret) VALUES ($1, $2, $3, $4) RETURNING created_at",
      [id, customerId, url.toString(), secret],
    );
    return { endpoint: { id, url: url.toString(), createdAt: toIso(inserted.rows[0].created_at) }, secret };
  }

  async listEndpoints(customerId: string): Promise<WebhookEndpoint[]> {
    const { rows } = await this.app.db.query<{ id: string; url: string; created_at: unknown }>(
      "SELECT id, url, created_at FROM webhook_endpoints WHERE customer_id = $1 AND deleted_at IS NULL ORDER BY seq",
      [customerId],
    );
    return rows.map((r) => ({ id: r.id, url: r.url, createdAt: toIso(r.created_at) }));
  }

  async deleteEndpoint(customerId: string, id: string): Promise<void> {
    const { rows } = await this.app.db.query(
      "UPDATE webhook_endpoints SET deleted_at = clock_timestamp() WHERE id = $1 AND customer_id = $2 AND deleted_at IS NULL RETURNING id",
      [id, customerId],
    );
    if (rows.length === 0) throw new HttpError(404, "not_found", `Webhook endpoint ${id} does not exist.`);
  }

  async deliveries(customerId: string, limit: number): Promise<WebhookDelivery[]> {
    const { rows } = await this.app.db.query<DeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.customer_id = $1 ORDER BY d.seq DESC LIMIT $2`,
      [customerId, limit],
    );
    return rows.map(toDelivery);
  }

  async ofFlow(flowId: string): Promise<WebhookDelivery[]> {
    const { rows } = await this.app.db.query<DeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.flow_id = $1 ORDER BY d.seq`,
      [flowId],
    );
    return rows.map(toDelivery);
  }

  /* ───────────── Outbox ───────────── */

  private async payloadData(uow: UnitOfWork, event: DemoEvent): Promise<WebhookPayload["data"]> {
    const d = event.data as unknown as Record<string, unknown>;
    switch (event.type) {
      case "wallet.activated":
      case "wallet.blocked":
        return { wallet: d.wallet as PartnerWallet };
      case "bank.deposit.received":
      case "mint.failed":
        return { mint: await this.sources.mintView(d.mintRequestId as string, uow.q) };
      case "mint.created":
      case "mint.awaiting_approval":
      case "mint.completed":
      case "mint.rejected":
      case "mint.expired":
        return { mint: await this.sources.mintView((d.mintRequest as { id: string }).id, uow.q) };
      case "redeem.failed":
        return { redemption: await this.sources.redemption(d.redemptionId as string, uow.q) };
      default:
        return { redemption: await this.sources.redemption((d.redemption as { id: string }).id, uow.q) };
    }
  }

  private async enqueue(uow: UnitOfWork, event: DemoEvent, meta: EventMeta): Promise<void> {
    const type = WEBHOOK_TYPE[event.type];
    if (!type || !meta.partnerId) return;
    const endpoints = await uow.q.query<{ id: string }>(
      "SELECT id FROM webhook_endpoints WHERE customer_id = $1 AND deleted_at IS NULL ORDER BY seq",
      [meta.partnerId],
    );
    if (endpoints.rows.length === 0) return;
    const payload: WebhookPayload = { id: newId("evt"), type, createdAt: event.at, data: await this.payloadData(uow, event) };
    const raw = JSON.stringify(payload);
    for (const endpoint of endpoints.rows) {
      await uow.q.query(
        `INSERT INTO webhook_deliveries (id, endpoint_id, customer_id, event_id, event_type, flow_id, payload, next_attempt_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())`,
        [newId("whd"), endpoint.id, meta.partnerId, payload.id, type, event.flowId, raw],
      );
    }
    uow.afterCommit(() => this.kick());
  }

  /* ───────────── Delivery worker ───────────── */

  start(): void {
    this.timer = setInterval(() => this.kick(), this.settings.pollMs);
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    void this.drain()
      .catch((error) => this.app.warn(`partner webhook worker: ${errorMessage(error)}`))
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
      const due = await this.app.db.query<DeliveryRow>(
        `SELECT ${DELIVERY_COLUMNS}, e.secret, e.deleted_at FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
          WHERE d.next_attempt_at IS NOT NULL AND d.next_attempt_at <= clock_timestamp()
          ORDER BY d.seq LIMIT 20`,
      );
      if (due.rows.length === 0) return;
      // One slow endpoint must not hold up everybody else's.
      await Promise.all(due.rows.map((row) => this.deliver(row)));
    }
  }

  /** One POST. Resolves with the status code, or with the reason there was no response. */
  private post(url: string, body: string, headers: Record<string, string>): Promise<{ status: number | null; error: string | null }> {
    return new Promise((resolve) => {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        return resolve({ status: null, error: "invalid URL" });
      }
      const host = target.hostname.replace(/^\[|\]$/g, "");
      // The connection's DNS lookup is guarded; an IP literal skips DNS, so it is checked here.
      if (!this.settings.allowPrivate && net.isIP(host) && isPrivateAddress(host)) {
        return resolve({ status: null, error: `refused: ${host} is a private, loopback or link-local address` });
      }
      const client = target.protocol === "https:" ? https : http;
      const request = client.request(
        target,
        {
          method: "POST",
          headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
          lookup: guardedLookup(this.settings.allowPrivate),
          timeout: this.settings.timeoutMs,
        },
        (response) => {
          response.resume(); // the body is not needed
          response.on("end", () => resolve({ status: response.statusCode ?? null, error: null }));
          response.on("error", (error) => resolve({ status: response.statusCode ?? null, error: errorMessage(error) }));
        },
      );
      request.on("timeout", () => request.destroy(new Error(`no answer within ${this.settings.timeoutMs / 1000}s`)));
      request.on("error", (error) =>
        resolve({ status: null, error: error instanceof UnsafeTargetError ? `refused: ${error.message}` : errorMessage(error) }),
      );
      request.end(body);
    });
  }

  private async deliver(row: DeliveryRow): Promise<void> {
    const attempt = toInt(row.attempts) + 1;
    let status: number | null = null;
    let error: string | null = null;

    if (row.deleted_at) {
      error = "endpoint deleted";
    } else {
      const timestamp = Math.floor(Date.now() / 1000);
      const result = await this.post(row.url, row.payload, {
        "content-type": "application/json",
        "user-agent": "vanda-webhooks/1.0",
        "x-vanda-event-id": row.event_id,
        "x-vanda-timestamp": String(timestamp),
        "x-vanda-signature": `v1=${signPayload(row.secret as string, timestamp, row.payload)}`,
        "x-vanda-delivery-id": row.id,
        "x-vanda-delivery-attempt": String(attempt),
      });
      status = result.status;
      error = result.error ?? (status !== null && status >= 200 && status < 300 ? null : `endpoint answered HTTP ${status}`);
    }

    const delivered = error === null;
    const giveUp = !delivered && (row.deleted_at !== null && row.deleted_at !== undefined ? true : attempt >= this.settings.maxAttempts);
    const backoffMs = Math.min(this.settings.maxBackoffMs, this.settings.baseBackoffMs * 2 ** (attempt - 1));

    await this.app.bus.transaction(async (uow) => {
      const { rows } = await uow.q.query<DeliveryRow>(
        `UPDATE webhook_deliveries d
            SET attempts = $2, last_status = $3, last_error = $4, last_attempt_at = clock_timestamp(),
                delivered_at = CASE WHEN $5::boolean THEN clock_timestamp() ELSE NULL END,
                next_attempt_at = CASE WHEN $5::boolean OR $6::boolean THEN NULL
                                       ELSE clock_timestamp() + ($7::double precision * interval '1 millisecond') END
          FROM webhook_endpoints e
         WHERE d.id = $1 AND e.id = d.endpoint_id
         RETURNING ${DELIVERY_COLUMNS}`,
        [row.id, attempt, status, error, delivered, giveUp, backoffMs],
      );
      const delivery = toDelivery(rows[0]);
      await uow.emit(delivered ? "webhook.delivered" : "webhook.failed", row.flow_id, { delivery }, { partnerId: row.customer_id });
    });
    if (!delivered) {
      this.app.warn(
        `partner webhook ${row.id} (${row.event_type}) attempt ${attempt} failed: ${error}${giveUp ? "; giving up" : `; retrying in ${backoffMs / 1000}s`}`,
      );
    }
  }
}
