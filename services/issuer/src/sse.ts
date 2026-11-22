/**
 * Server-sent events, one wire format for every stream: unnamed messages (`data: <json>`), `id: <seq>`
 * on persisted events (none on `chain.block`), `retry: 2000`, and a `: ping` comment every 15 seconds.
 * A reconnecting browser sends Last-Event-ID, which wins over `?since=`.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DemoEvent } from "../../../shared/types.ts";
import { header } from "./auth.ts";
import { errorMessage } from "./errors.ts";
import type { EventBus, EventMeta } from "./events.ts";

export interface StreamOptions {
  bus: EventBus;
  /** Persisted events after `since`, oldest first, already filtered for this stream. */
  replay: (since: number) => Promise<DemoEvent[]>;
  /** Which live events this stream carries. */
  filter: (event: DemoEvent, persisted: boolean, meta: EventMeta) => boolean;
  warn: (message: string) => void;
  onClose?: () => void;
}

export function sinceOf(request: FastifyRequest): number | null {
  const requested = header(request, "last-event-id") ?? (request.query as { since?: string } | undefined)?.since;
  return requested !== undefined && /^\d+$/.test(requested) ? Number(requested) : null;
}

export async function openStream(request: FastifyRequest, reply: FastifyReply, options: StreamOptions): Promise<void> {
  const since = sinceOf(request);

  reply.hijack();
  const response = reply.raw;
  response.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>), // CORS headers set by the plugin
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  response.write("retry: 2000\n: connected\n\n");

  let lastSent = since ?? 0;
  let replaying = since !== null;
  const held: [DemoEvent, boolean][] = [];
  const write = (event: DemoEvent, persisted: boolean) => {
    if (persisted) {
      if (event.seq <= lastSent) return;
      lastSent = event.seq;
      response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    } else {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  };

  // Subscribe before replaying so nothing committed in between is lost; duplicates are dropped by seq.
  const unsubscribe = options.bus.subscribe((event, persisted, meta) => {
    if (!options.filter(event, persisted, meta)) return;
    if (replaying) held.push([event, persisted]);
    else write(event, persisted);
  });
  const heartbeat = setInterval(() => response.write(": ping\n\n"), 15_000);
  request.raw.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    options.onClose?.();
  });

  if (since !== null) {
    try {
      for (const event of await options.replay(since)) write(event, true);
    } catch (error) {
      options.warn(`event replay failed: ${errorMessage(error)}`);
    }
    replaying = false;
    for (const [event, persisted] of held) write(event, persisted);
  }
}
