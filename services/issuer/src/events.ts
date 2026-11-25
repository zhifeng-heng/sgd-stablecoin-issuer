/**
 * Event bus backed by the append-only `events` table (which is also the audit log).
 *
 * An event is written inside the same database transaction as the state change it reports,
 * and only handed to live subscribers after that transaction has committed. `chain.block`
 * is the one exception: it is streamed but never persisted.
 *
 * Each persisted event also records the partner it belongs to (not part of the wire format),
 * which is what the partner event stream filters on. Hooks registered with `onEmit` run inside
 * the same transaction, which is how the partner webhook outbox stays in step with the events.
 */
import type { BlockInfo, DemoEvent, EventMap, EventType } from "../../../shared/types.ts";
import type { Db, Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";

export type PersistedEventType = Exclude<EventType, "chain.block">;
export interface EventMeta {
  partnerId: string | null;
}
type Listener = (event: DemoEvent, persisted: boolean, meta: EventMeta) => void;
export type EmitHook = (uow: UnitOfWork, event: DemoEvent, meta: EventMeta) => Promise<void>;

interface EventRow {
  seq: unknown;
  at: unknown;
  type: string;
  flow_id: string | null;
  data: unknown;
  partner_id?: string | null;
}

function toEvent(row: EventRow): DemoEvent {
  return {
    seq: toInt(row.seq),
    at: toIso(row.at),
    type: row.type,
    flowId: row.flow_id,
    data: typeof row.data === "string" ? JSON.parse(row.data) : row.data,
  } as DemoEvent;
}

/** The partner an event is about, when the payload says so directly. */
function partnerFromData(type: PersistedEventType, data: unknown): string | null | undefined {
  const d = data as Record<string, unknown>;
  switch (type) {
    case "customer.created":
    case "customer.activated":
    case "customer.blocked":
      return (d.customer as { id: string }).id;
    case "screening.completed":
    case "bank.deposit.received":
      return d.customerId as string;
    case "partner.created":
    case "wallet.activated":
    case "wallet.blocked":
      return d.partnerId as string;
    case "api.request":
      return (d.request as { partnerId: string }).partnerId;
    default:
      return undefined;
  }
}

/** Issuer-wide events with no partner that a guided-demo story may see: all public on the chain. */
export const STORY_SHARED_TYPES = [
  "recon.completed",
  "attestation.confirmed",
  "guard.unbacked_mint.rejected",
  "control.paused",
  "control.unpaused",
  "control.allowance.set",
] as const;

/** Whether a story sees an event: its own partners', a shared issuer-wide one, or a new block. */
export function storySees(event: DemoEvent, meta: EventMeta, partnerIds: ReadonlySet<string>): boolean {
  if (meta.partnerId) return partnerIds.has(meta.partnerId);
  return event.type === "chain.block" || (STORY_SHARED_TYPES as readonly string[]).includes(event.type);
}

/** A database transaction plus the events written in it, published once it commits. */
export class UnitOfWork {
  readonly pending: { event: DemoEvent; meta: EventMeta }[] = [];
  readonly committed: (() => void)[] = [];
  private locked = false;

  constructor(
    readonly q: Queryable,
    private readonly bus: EventBus,
  ) {}

  async emit<K extends PersistedEventType>(
    type: K,
    flowId: string | null,
    data: EventMap[K],
    options: { partnerId?: string | null } = {},
  ): Promise<DemoEvent> {
    if (!this.locked) {
      // Serialises event-writing transactions so `seq` order is commit order, even with a connection pool.
      await this.q.query("SELECT pg_advisory_xact_lock(7403001)");
      this.locked = true;
    }
    let partnerId = options.partnerId !== undefined ? options.partnerId : partnerFromData(type, data);
    if (partnerId === undefined) partnerId = flowId ? await this.partnerOfFlow(flowId) : null;

    const { rows } = await this.q.query<EventRow>(
      "INSERT INTO events (type, flow_id, data, partner_id) VALUES ($1, $2, $3::jsonb, $4) RETURNING seq, at, type, flow_id, data",
      [type, flowId, JSON.stringify(data), partnerId],
    );
    const event = toEvent(rows[0]);
    const meta = { partnerId };
    this.pending.push({ event, meta });
    for (const hook of this.bus.hooks) await hook(this, event, meta);
    return event;
  }

  /** Runs `fn` once the transaction has committed (never if it rolls back). */
  afterCommit(fn: () => void): void {
    this.committed.push(fn);
  }

  private async partnerOfFlow(flowId: string): Promise<string | null> {
    const { rows } = await this.q.query<{ customer_id: string }>(
      "SELECT customer_id FROM mint_requests WHERE id = $1 UNION ALL SELECT customer_id FROM redemptions WHERE id = $1",
      [flowId],
    );
    return rows[0]?.customer_id ?? null;
  }
}

export class EventBus {
  private listeners = new Set<Listener>();
  private _lastSeq = 0;
  readonly hooks: EmitHook[] = [];

  constructor(private readonly db: Db) {}

  async init(): Promise<void> {
    const { rows } = await this.db.query<{ seq: unknown }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM events");
    this._lastSeq = toInt(rows[0].seq);
  }

  /** Seq of the newest persisted event that has been published. */
  get lastSeq(): number {
    return this._lastSeq;
  }

  onEmit(hook: EmitHook): void {
    this.hooks.push(hook);
  }

  /** Runs `fn` in one transaction; events emitted through the unit of work are streamed after commit. */
  async transaction<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T> {
    let pending: UnitOfWork["pending"] = [];
    let committed: (() => void)[] = [];
    const result = await this.db.tx(async (q) => {
      const uow = new UnitOfWork(q, this);
      const value = await fn(uow);
      pending = uow.pending;
      committed = uow.committed;
      return value;
    });
    this.publish(pending);
    for (const fn of committed) {
      try {
        fn();
      } catch {
        // after-commit work is best effort; whatever it starts has its own retries
      }
    }
    return result;
  }

  /** One event in its own transaction. */
  async emit<K extends PersistedEventType>(
    type: K,
    flowId: string | null,
    data: EventMap[K],
    options: { partnerId?: string | null } = {},
  ): Promise<void> {
    await this.transaction((uow) => uow.emit(type, flowId, data, options));
  }

  private publish(events: UnitOfWork["pending"]): void {
    for (const { event, meta } of events) {
      if (event.seq > this._lastSeq) this._lastSeq = event.seq;
      for (const listener of this.listeners) {
        try {
          listener(event, true, meta);
        } catch {
          // a broken subscriber must not affect the others
        }
      }
    }
  }

  /** Streamed, not persisted: carries the latest persisted seq and gets no SSE id. */
  publishBlock(block: BlockInfo): void {
    const event: DemoEvent = {
      seq: this._lastSeq,
      at: new Date().toISOString(),
      type: "chain.block",
      flowId: null,
      data: block,
    };
    for (const listener of this.listeners) {
      try {
        listener(event, false, { partnerId: null });
      } catch {
        // see above
      }
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Persisted events with seq greater than `since`, oldest first, optionally of one partner or one flow. */
  async replay(since: number, filter: { partnerId?: string; flowId?: string } = {}): Promise<DemoEvent[]> {
    const conditions = ["seq > $1"];
    const params: unknown[] = [since];
    if (filter.partnerId !== undefined) {
      params.push(filter.partnerId);
      conditions.push(`partner_id = $${params.length}`);
    }
    if (filter.flowId !== undefined) {
      params.push(filter.flowId);
      conditions.push(`flow_id = $${params.length}`);
    }
    const { rows } = await this.db.query<EventRow>(
      `SELECT seq, at, type, flow_id, data FROM events WHERE ${conditions.join(" AND ")} ORDER BY seq`,
      params,
    );
    return rows.map(toEvent);
  }

  /**
   * Persisted events a guided-demo story may see, after `since`: those of its own partners, and the
   * shared issuer-wide ones (storySees). Oldest first; with a limit, the newest `limit` of them.
   */
  async forStory(since: number, partnerIds: string[], options: { limit?: number; until?: number } = {}): Promise<DemoEvent[]> {
    const params: unknown[] = [since];
    const placeholder = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const own = partnerIds.map(placeholder);
    const shared = STORY_SHARED_TYPES.map(placeholder);
    const mine = own.length ? `partner_id IN (${own.join(", ")}) OR ` : "";
    // `until`: no newer than the snapshot it goes with, so a stream that carries on from there repeats nothing.
    const until = options.until !== undefined ? ` AND seq <= ${placeholder(options.until)}` : "";
    const where = `seq > $1${until} AND (${mine}(partner_id IS NULL AND type IN (${shared.join(", ")})))`;
    const limit = options.limit ? Math.max(1, Math.floor(options.limit)) : null;
    const order = limit ? `ORDER BY seq DESC LIMIT ${limit}` : "ORDER BY seq";
    const { rows } = await this.db.query<EventRow>(`SELECT seq, at, type, flow_id, data FROM events WHERE ${where} ${order}`, params);
    const events = rows.map(toEvent);
    return limit ? events.reverse() : events;
  }

  /** Every persisted event of one flow, oldest first. */
  async ofFlow(flowId: string, q: Queryable = this.db): Promise<DemoEvent[]> {
    const { rows } = await q.query<EventRow>(
      "SELECT seq, at, type, flow_id, data FROM events WHERE flow_id = $1 ORDER BY seq",
      [flowId],
    );
    return rows.map(toEvent);
  }

  /** The newest `limit` persisted events, oldest first, with the seq they run up to. */
  async recent(limit: number): Promise<{ events: DemoEvent[]; lastSeq: number }> {
    const { rows } = await this.db.query<EventRow>(
      "SELECT seq, at, type, flow_id, data FROM events ORDER BY seq DESC LIMIT $1",
      [limit],
    );
    const events = rows.map(toEvent).reverse();
    return { events, lastSeq: events.length ? events[events.length - 1].seq : 0 };
  }
}
