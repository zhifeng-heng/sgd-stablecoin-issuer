/**
 * The partner API under /v1, implemented exactly as listed in shared/api-v1.ts.
 *
 * Every authenticated call is written to the request log before the answer goes out, so the record
 * exists by the time the partner sees the response. POST and DELETE also emit `api.request`.
 * Rate limits: per client IP on everything under /v1, and per partner (API key) on the partner routes.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { PublicConfig } from "../../../shared/api-v1.ts";
import type { DemoEvent, MintStatus, RedemptionStatus } from "../../../shared/types.ts";
import type { ApiLog } from "./apiLog.ts";
import { redact } from "./apiLog.ts";
import type { App } from "./app.ts";
import { bearer, header } from "./auth.ts";
import type { Customers } from "./customers.ts";
import { HttpError, errorMessage } from "./errors.ts";
import type { Flows } from "./flows.ts";
import type { Mints } from "./mints.ts";
import type { PartnerWebhooks } from "./partnerWebhooks.ts";
import type { Partners } from "./partners.ts";
import type { RateLimiter } from "./ratelimit.ts";
import type { Redemptions } from "./redemptions.ts";
import { INTERNAL_ERROR, errorToResponse } from "./respond.ts";
import * as S from "./schemas.ts";
import { openStream } from "./sse.ts";

declare module "fastify" {
  interface FastifyRequest {
    startedAt?: number;
    partnerId?: string;
    flowId?: string | null;
    idempotencyKey?: string | null;
    logged?: boolean;
  }
}

export interface V1Deps {
  app: App;
  partners: Partners;
  customers: Customers;
  mints: Mints;
  redemptions: Redemptions;
  webhooks: PartnerWebhooks;
  apiLog: ApiLog;
  flows: Flows;
  limiter: RateLimiter;
  publicConfig: () => PublicConfig;
  openapi: () => Record<string, unknown>;
  docsHtml: () => string;
}

const MINT_STATUSES: MintStatus[] = ["awaiting_funds", "expired", "funds_received", "awaiting_approval", "approved", "attesting", "minting", "completed", "rejected", "failed"];
const REDEMPTION_STATUSES: RedemptionStatus[] = ["requested", "tokens_received", "awaiting_approval", "approved", "rejected", "burned", "paid_out", "completed", "failed"];

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    throw new HttpError(400, "invalid_request", detail);
  }
  return result.data;
}

function limitOf(request: FastifyRequest): number {
  const raw = (request.query as { limit?: string }).limit;
  if (raw === undefined || raw === "") return 50;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 200) throw new HttpError(400, "invalid_request", "limit must be a whole number from 1 to 200.");
  return n;
}

function statusOf<T extends string>(request: FastifyRequest, allowed: T[]): T | undefined {
  const raw = (request.query as { status?: string }).status;
  if (raw === undefined || raw === "") return undefined;
  if (!allowed.includes(raw as T)) throw new HttpError(400, "invalid_request", `status must be one of ${allowed.join(", ")}.`);
  return raw as T;
}

const pathOf = (request: FastifyRequest) => request.url.split("?")[0];

export function registerV1(server: FastifyInstance, deps: V1Deps): void {
  const { app, partners, customers, mints, redemptions, webhooks, apiLog, flows, limiter } = deps;
  const { rateLimits } = app.config;

  async function logRequest(request: FastifyRequest, statusCode: number, errorCode: string | null): Promise<void> {
    if (!request.partnerId || request.logged) return;
    request.logged = true;
    try {
      await apiLog.record({
        at: new Date(request.startedAt ?? Date.now()).toISOString(),
        partnerId: request.partnerId,
        method: request.method,
        path: pathOf(request),
        statusCode,
        durationMs: Math.max(0, Date.now() - (request.startedAt ?? Date.now())),
        idempotencyKey: request.idempotencyKey ?? header(request, "idempotency-key") ?? null,
        body: request.method === "GET" ? null : redact(request.body),
        flowId: request.flowId ?? null,
        errorCode,
      });
    } catch (error) {
      app.warn(`request log: could not record ${request.method} ${pathOf(request)}: ${errorMessage(error)}`);
    }
  }

  /** Runs a POST under its Idempotency-Key, if there is one. */
  async function idempotent(
    request: FastifyRequest,
    reply: FastifyReply,
    handler: () => Promise<{ status: number; body: unknown; flowId: string | null }>,
  ): Promise<FastifyReply> {
    const partnerId = request.partnerId as string;
    const key = header(request, "idempotency-key")?.trim() || null;
    request.idempotencyKey = key;
    if (!key) {
      const result = await handler();
      request.flowId = result.flowId;
      return reply.status(result.status).send(result.body);
    }
    const hash = apiLog.requestHash(request.method, pathOf(request), request.body ?? {});
    const stored = await apiLog.claim(partnerId, key, request.method, pathOf(request), hash);
    if (stored) {
      request.flowId = stored.flowId;
      return reply.status(stored.statusCode).header("idempotent-replayed", "true").send(stored.body);
    }
    let result: { status: number; body: unknown; flowId: string | null };
    try {
      result = await handler();
    } catch (error) {
      const mapped = errorToResponse(error);
      await apiLog.complete(partnerId, key, { statusCode: mapped?.status ?? 500, body: mapped?.body ?? INTERNAL_ERROR, flowId: null });
      throw error;
    }
    await apiLog.complete(partnerId, key, { statusCode: result.status, body: result.body, flowId: result.flowId });
    request.flowId = result.flowId;
    return reply.status(result.status).send(result.body);
  }

  server.register(
    async (v1) => {
      v1.addHook("onRequest", async (request) => {
        request.startedAt = Date.now();
        limiter.hit(`ip:${request.ip}`, rateLimits.perIpPerMinute, "from this address");
      });

      /* ───────────── Public ───────────── */

      v1.get("/config", async () => deps.publicConfig());
      v1.get("/openapi.json", async () => deps.openapi());
      v1.get("/docs", async (_request, reply) => reply.type("text/html; charset=utf-8").send(deps.docsHtml()));

      v1.get<{ Params: { id: string }; Querystring: { t?: string } }>("/flows/:id", async (request) =>
        flows.view(request.params.id, request.query.t),
      );

      v1.get<{ Params: { id: string }; Querystring: { t?: string } }>("/flows/:id/stream", async (request, reply) => {
        const { id } = request.params;
        if (!(await flows.exists(id, request.query.t))) throw new HttpError(404, "not_found", "No such flow.");
        await openStream(request, reply, {
          bus: app.bus,
          warn: app.warn,
          replay: (since) => app.bus.replay(since, { flowId: id }),
          filter: (event: DemoEvent, persisted) =>
            persisted
              ? event.flowId === id
              : event.type === "chain.block" && event.data.txHashes.some((hash) => app.chain.flowOfTx(hash) === id),
        });
      });

      /* ───────────── Partner (API key) ───────────── */

      v1.register(async (partner) => {
        partner.addHook("onRequest", async (request) => {
          const streaming = pathOf(request) === "/v1/events/stream";
          const key = bearer(request, streaming);
          const partnerId = key ? await partners.authenticate(key) : null;
          if (!partnerId) {
            throw new HttpError(401, "unauthorized", "Send your partner API key as Authorization: Bearer vsk_test_….");
          }
          request.partnerId = partnerId;
          limiter.hit(`key:${partnerId}`, rateLimits.perKeyPerMinute, "with this API key");
        });

        // Recorded before the answer leaves, so the log entry exists when the partner reads it back.
        partner.addHook("onSend", async (request, reply, payload) => {
          let errorCode: string | null = null;
          if (reply.statusCode >= 400 && typeof payload === "string") {
            try {
              errorCode = (JSON.parse(payload) as { error?: string }).error ?? null;
            } catch {
              // not JSON
            }
          }
          await logRequest(request, reply.statusCode, errorCode);
          return payload;
        });

        partner.get("/partner", async (request) => ({ partner: await partners.get(request.partnerId as string) }));

        partner.post("/wallets", async (request, reply) => {
          const body = parse(S.createWalletBody, request.body);
          return idempotent(request, reply, async () => ({
            status: 201,
            body: { wallet: await customers.registerWallet(request.partnerId as string, body.address, body.label || null) },
            flowId: null,
          }));
        });

        partner.get("/wallets", async (request) => ({ wallets: (await customers.get(request.partnerId as string)).wallets }));

        partner.post("/mints", async (request, reply) => {
          const body = parse(S.createMintBody, request.body);
          return idempotent(request, reply, async () => {
            const mint = await mints.createIntent(request.partnerId as string, body as { amountCents: number; walletAddress: `0x${string}` });
            return { status: 201, body: { mint }, flowId: mint.id };
          });
        });

        partner.get("/mints", async (request) => ({
          mints: await mints.listForPartner(request.partnerId as string, { limit: limitOf(request), status: statusOf(request, MINT_STATUSES) }),
        }));

        partner.get<{ Params: { id: string } }>("/mints/:id", async (request) => {
          const mint = await mints.viewForPartner(request.partnerId as string, request.params.id);
          request.flowId = mint.id;
          return { mint };
        });

        partner.post("/redemptions", async (request, reply) => {
          const body = parse(S.createRedemptionV1Body, request.body);
          return idempotent(request, reply, async () => {
            const redemption = await redemptions.createV1(request.partnerId as string, body as Parameters<Redemptions["createV1"]>[1]);
            return { status: 201, body: { redemption }, flowId: redemption.id };
          });
        });

        partner.get("/redemptions", async (request) => ({
          redemptions: await redemptions.listForPartner(request.partnerId as string, {
            limit: limitOf(request),
            status: statusOf(request, REDEMPTION_STATUSES),
          }),
        }));

        partner.get<{ Params: { id: string } }>("/redemptions/:id", async (request) => {
          const redemption = await redemptions.getForPartner(request.partnerId as string, request.params.id);
          request.flowId = redemption.id;
          return { redemption };
        });

        partner.get("/balances", async (request) => {
          const { wallets } = await customers.get(request.partnerId as string);
          const head = await app.chain.client.getBlockNumber();
          return {
            wallets: await Promise.all(
              wallets.map(async (w) => {
                const [units, frozen] = await Promise.all([app.chain.balanceOf(w.address, head), app.chain.isFrozen(w.address)]);
                return { address: w.address, balanceCents: Number(units / 10_000n), frozen };
              }),
            ),
          };
        });

        partner.post("/webhook-endpoints", async (request, reply) => {
          const body = parse(S.createWebhookEndpointBody, request.body);
          return idempotent(request, reply, async () => ({
            status: 201,
            body: await webhooks.createEndpoint(request.partnerId as string, body.url),
            flowId: null,
          }));
        });

        partner.get("/webhook-endpoints", async (request) => ({ endpoints: await webhooks.listEndpoints(request.partnerId as string) }));

        partner.delete<{ Params: { id: string } }>("/webhook-endpoints/:id", async (request) => {
          await webhooks.deleteEndpoint(request.partnerId as string, request.params.id);
          return { ok: true as const };
        });

        partner.get("/webhook-deliveries", async (request) => ({
          deliveries: await webhooks.deliveries(request.partnerId as string, limitOf(request)),
        }));

        partner.get("/requests", async (request) => ({ requests: await apiLog.list(request.partnerId as string, limitOf(request)) }));

        partner.get("/events/stream", async (request, reply) => {
          const partnerId = request.partnerId as string;
          // A stream never "finishes", so it is logged when it opens.
          await logRequest(request, 200, null);
          await openStream(request, reply, {
            bus: app.bus,
            warn: app.warn,
            replay: (since) => app.bus.replay(since, { partnerId }),
            filter: (_event, persisted, meta) => persisted && meta.partnerId === partnerId,
          });
        });
      });
    },
    { prefix: "/v1" },
  );
}
