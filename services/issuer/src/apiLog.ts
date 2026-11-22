/**
 * The partner API's request log and idempotency keys.
 *
 * Every authenticated /v1 call is recorded (method, path, status, duration, the body with secrets
 * removed, and the mint or redemption it created or acted on). POST and DELETE calls also emit an
 * `api.request` event, so they appear in the live feed and on the flow tracker.
 *
 * Idempotency: a POST with an `Idempotency-Key` header is stored with a hash of its body. A repeat
 * with the same key and body gets the first response back; the same key with a different body is 409.
 */
import crypto from "node:crypto";
import type { ApiRequestRecord } from "../../../shared/api-v1.ts";
import type { App } from "./app.ts";
import { toInt, toIso } from "./db.ts";
import { HttpError } from "./errors.ts";
import { newId } from "./util.ts";

interface RequestRow {
  id: string;
  at: unknown;
  customer_id: string;
  method: string;
  path: string;
  status_code: number;
  duration_ms: number;
  idempotency_key: string | null;
  body: unknown;
  flow_id: string | null;
  error_code: string | null;
}

const COLUMNS = "id, at, customer_id, method, path, status_code, duration_ms, idempotency_key, body, flow_id, error_code";
const SECRET_KEYS = /^(password|secret|accountsecret|apikey|api_key|token|access_token|privatekey|private_key)$/i;

function toRecord(row: RequestRow): ApiRequestRecord {
  return {
    id: row.id,
    at: toIso(row.at),
    partnerId: row.customer_id,
    method: row.method,
    path: row.path,
    statusCode: row.status_code,
    durationMs: toInt(row.duration_ms),
    idempotencyKey: row.idempotency_key,
    body: typeof row.body === "string" ? JSON.parse(row.body) : row.body,
    flowId: row.flow_id,
    errorCode: row.error_code,
  };
}

const shorten = (value: string) => (value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value);

/** A copy of the body that is safe to show: permit r/s shortened, anything secret-looking removed. */
export function redact(body: unknown, key = ""): unknown {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") {
    if (SECRET_KEYS.test(key)) return "[redacted]";
    if (key === "r" || key === "s") return shorten(body);
    return body.length > 500 ? `${body.slice(0, 500)}…` : body;
  }
  if (Array.isArray(body)) return body.slice(0, 50).map((v) => redact(v));
  if (typeof body === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : redact(v, k);
    return out;
  }
  return body;
}

/** JSON with object keys sorted, so the same body always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export interface StoredResponse {
  statusCode: number;
  body: unknown;
  flowId: string | null;
}

export class ApiLog {
  constructor(private readonly app: App) {}

  async record(entry: Omit<ApiRequestRecord, "id">): Promise<ApiRequestRecord> {
    const record: ApiRequestRecord = { id: newId("req"), ...entry };
    const emitted = entry.method === "POST" || entry.method === "DELETE";
    await this.app.bus.transaction(async (uow) => {
      await uow.q.query(
        `INSERT INTO api_requests (id, at, customer_id, method, path, status_code, duration_ms, idempotency_key, body, flow_id, error_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
        [
          record.id,
          record.at,
          record.partnerId,
          record.method,
          record.path,
          record.statusCode,
          record.durationMs,
          record.idempotencyKey,
          JSON.stringify(record.body ?? null),
          record.flowId,
          record.errorCode,
        ],
      );
      if (emitted) await uow.emit("api.request", record.flowId, { request: record }, { partnerId: record.partnerId });
    });
    return record;
  }

  async list(customerId: string, limit: number): Promise<ApiRequestRecord[]> {
    const { rows } = await this.app.db.query<RequestRow>(
      `SELECT ${COLUMNS} FROM api_requests WHERE customer_id = $1 ORDER BY seq DESC LIMIT $2`,
      [customerId, limit],
    );
    return rows.map(toRecord);
  }

  /** The partner API call that created a flow (the first successful POST tied to it). */
  async creatorOf(flowId: string): Promise<ApiRequestRecord | null> {
    const { rows } = await this.app.db.query<RequestRow>(
      `SELECT ${COLUMNS} FROM api_requests WHERE flow_id = $1 AND method = 'POST' AND status_code < 300 ORDER BY seq LIMIT 1`,
      [flowId],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async ofFlow(flowId: string): Promise<ApiRequestRecord[]> {
    const { rows } = await this.app.db.query<RequestRow>(`SELECT ${COLUMNS} FROM api_requests WHERE flow_id = $1 ORDER BY seq`, [flowId]);
    return rows.map(toRecord);
  }

  /* ───────────── Idempotency ───────────── */

  requestHash(method: string, path: string, body: unknown): string {
    return crypto.createHash("sha256").update(`${method} ${path} ${canonical(body)}`).digest("hex");
  }

  /**
   * Claims `key` for this request. Returns the stored response when the same request was handled
   * before, null when this request should go ahead. Throws 409 on a different body or a request
   * with the same key that is still running.
   */
  async claim(customerId: string, key: string, method: string, path: string, hash: string): Promise<StoredResponse | null> {
    if (key.length > 255) throw new HttpError(400, "invalid_request", "Idempotency-Key must be at most 255 characters.");
    const inserted = await this.app.db.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash, method, path) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING RETURNING key`,
      [customerId, key, hash, method, path],
    );
    if (inserted.rows.length > 0) return null;
    const { rows } = await this.app.db.query<{ request_hash: string; status_code: number | null; response: unknown; flow_id: string | null }>(
      "SELECT request_hash, status_code, response, flow_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2",
      [customerId, key],
    );
    const stored = rows[0];
    if (!stored || stored.request_hash !== hash) {
      throw new HttpError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different request body.");
    }
    if (stored.status_code === null) {
      throw new HttpError(409, "idempotency_conflict", "A request with this Idempotency-Key is still being handled. Retry shortly.");
    }
    return {
      statusCode: stored.status_code,
      body: typeof stored.response === "string" ? JSON.parse(stored.response) : stored.response,
      flowId: stored.flow_id,
    };
  }

  async complete(customerId: string, key: string, response: StoredResponse): Promise<void> {
    if (response.statusCode >= 500) {
      // A server-side failure is not a final answer: let the partner retry with the same key.
      await this.app.db.query("DELETE FROM idempotency_keys WHERE customer_id = $1 AND key = $2", [customerId, key]);
      return;
    }
    await this.app.db.query(
      "UPDATE idempotency_keys SET status_code = $3, response = $4::jsonb, flow_id = $5 WHERE customer_id = $1 AND key = $2",
      [customerId, key, response.statusCode, JSON.stringify(response.body), response.flowId],
    );
  }
}
