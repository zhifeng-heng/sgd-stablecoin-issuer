/**
 * Sandbox reserve bank.
 *
 * A real, separate service with its own database: accounts, double-entry movements,
 * virtual accounts, idempotent transfers and payouts, and signed webhooks on credits.
 * The money is test money, created from the `external-world` account. Everything else
 * behaves like a bank API, so the issuer can later be pointed at a real bank instead.
 */
import crypto from "node:crypto";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import type { BankTransferBody } from "../../../shared/types.ts";
import { config } from "./config.ts";
import { migrate, openDb } from "./db.ts";
import { Bank, BankError, EXTERNAL_WORLD_ID } from "./bank.ts";
import { WebhookDispatcher } from "./webhooks.ts";

const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const amountCents = z.number().int().positive().max(config.maxAmountCents);
const text = (max: number) => z.string().trim().min(1).max(max);

const openAccountBody = z.object({ ownerName: text(200) });
const sandboxFundBody = z.object({ amountCents });
const transferBody = z
  .object({
    fromAccountId: text(100),
    toVirtualAccountNumber: text(100).optional(),
    toAccountId: text(100).optional(),
    amountCents,
    reference: z.string().trim().max(200),
  })
  .refine((b) => (b.toVirtualAccountNumber === undefined) !== (b.toAccountId === undefined), {
    message: "Provide exactly one of toVirtualAccountNumber or toAccountId.",
  });
const virtualAccountBody = z.object({ beneficiaryAccountId: text(100), reference: text(200) });
const webhookBody = z.object({ url: z.url() });
const payoutBody = z.object({
  fromAccountId: text(100),
  toAccountId: text(100),
  amountCents,
  reference: text(200),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    throw new BankError(400, "invalid_request", detail);
  }
  return result.data;
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function main() {
  const db = await openDb({
    databaseUrl: config.databaseUrl,
    dataDir: path.join(config.dataDir, "pg"),
    schema: "bank",
  });
  const ran = await migrate(db, config.migrationsDir);

  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: config.trustProxy });
  const log = {
    info: (msg: string) => console.log(msg),
    warn: (msg: string) => console.warn(msg),
  };

  const bank = new Bank(db, config.maxAmountCents);
  const dispatcher = new WebhookDispatcher(db, config, log);
  bank.onOutboxWrite = () => dispatcher.kick();

  if (config.hosted && config.corsOrigins.length === 0) {
    throw new Error("CORS_ORIGINS (or PUBLIC_WEB_URL) is required in hosted mode: the web app's origin, e.g. https://app.example.com.");
  }
  await app.register(cors, {
    origin: (origin, callback) =>
      callback(null, !origin || config.corsOrigins.includes(origin.replace(/\/+$/, "")) || (!config.hosted && LOCALHOST_ORIGIN.test(origin))),
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-account-secret", "idempotency-key"],
    maxAge: 600,
  });

  // An empty JSON body is treated as {} rather than rejected.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    try {
      done(null, body === "" ? {} : JSON.parse(body as string));
    } catch {
      done(new BankError(400, "invalid_json", "The request body is not valid JSON."), undefined);
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof BankError) {
      return reply.status(error.status).send({ error: error.code, message: error.message });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: "bad_request", message: (error as Error).message });
    }
    console.error(error);
    return reply.status(500).send({ error: "internal_error", message: "The sandbox bank hit an unexpected error." });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({ error: "not_found", message: `No route ${request.method} ${request.url}` }),
  );

  function requireIssuer(request: FastifyRequest): void {
    const auth = header(request, "authorization") ?? "";
    const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const a = crypto.createHash("sha256").update(presented).digest();
    const b = crypto.createHash("sha256").update(config.apiKey).digest();
    if (!presented || !crypto.timingSafeEqual(a, b)) {
      throw new BankError(401, "invalid_api_key", "Missing or wrong bank API key.");
    }
  }

  app.get("/health", async () => ({
    ok: true,
    service: "sandbox-reserve-bank",
    name: config.bankName,
    database: db.kind,
    // Double entry: every movement debits one account and credits another, so this is always zero.
    sumOfAllBalancesCents: await bank.sumOfAllBalances(),
  }));

  /* ───────────── Customer-side API (the customer's own banking app) ───────────── */

  app.post("/accounts", async (request, reply) => {
    const body = parse(openAccountBody, request.body);
    const { account, accountSecret } = await bank.openAccount(body.ownerName, "customer");
    return reply.status(201).send({ account, accountSecret });
  });

  app.get<{ Params: { id: string } }>("/accounts/:id", async (request) => {
    await bank.authenticateCustomer(request.params.id, header(request, "x-account-secret"));
    return { account: await bank.getAccount(request.params.id) };
  });

  // Test money: a real movement from the external-world account, which is the only one allowed below zero.
  app.post<{ Params: { id: string } }>("/accounts/:id/sandbox-fund", async (request) => {
    await bank.authenticateCustomer(request.params.id, header(request, "x-account-secret"));
    const body = parse(sandboxFundBody, request.body);
    const { txn } = await bank.move({
      fromAccountId: EXTERNAL_WORLD_ID,
      toAccountId: request.params.id,
      amountCents: body.amountCents,
      reference: "Sandbox funding (test money)",
      virtualAccountNumber: null,
      kind: "sandbox_fund",
      idempotencyKey: null,
      // Checked inside the same transaction as the credit, with the account row locked.
      dailyCapCents: config.sandboxFundDailyLimitCents,
    });
    return { account: await bank.getAccount(request.params.id), txn };
  });

  app.post("/transfers", async (request, reply) => {
    const body = parse(transferBody, request.body) satisfies BankTransferBody;
    await bank.authenticateCustomer(body.fromAccountId, header(request, "x-account-secret"));

    let toAccountId: string;
    let virtualAccountNumber: string | null = null;
    if (body.toVirtualAccountNumber !== undefined) {
      const va = await bank.resolveVirtualAccount(body.toVirtualAccountNumber);
      toAccountId = va.beneficiaryAccountId;
      virtualAccountNumber = va.number;
    } else {
      toAccountId = body.toAccountId as string;
      if (toAccountId === EXTERNAL_WORLD_ID) {
        throw new BankError(422, "invalid_destination", "The external-world account cannot receive transfers.");
      }
    }

    const { txn, replayed } = await bank.move({
      fromAccountId: body.fromAccountId,
      toAccountId,
      amountCents: body.amountCents,
      reference: body.reference,
      virtualAccountNumber,
      kind: "transfer",
      idempotencyKey: header(request, "idempotency-key") ?? null,
    });
    return reply.status(replayed ? 200 : 201).send({ txn });
  });

  /* ───────────── Issuer-side API (Authorization: Bearer <BANK_API_KEY>) ───────────── */

  app.register(async (issuer) => {
    issuer.addHook("onRequest", async (request) => requireIssuer(request));

    // Open a trust account.
    issuer.post("/accounts", async (request, reply) => {
      const body = parse(openAccountBody, request.body);
      const { account } = await bank.openAccount(body.ownerName, "trust");
      return reply.status(201).send({ account });
    });

    // Balance.
    issuer.get<{ Params: { id: string } }>("/accounts/:id", async (request) => ({
      account: await bank.requireTrustAccount(request.params.id),
      asOf: new Date().toISOString(),
    }));

    // Statement, newest first.
    issuer.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/accounts/:id/statement", async (request) => {
      const account = await bank.requireTrustAccount(request.params.id);
      const limit = Math.min(500, Math.max(1, Number.parseInt(request.query.limit ?? "50", 10) || 50));
      return { account, transactions: await bank.statement(account.id, limit), asOf: new Date().toISOString() };
    });

    // Where to send `account.credited` webhooks for this account.
    issuer.put<{ Params: { id: string } }>("/accounts/:id/webhook", async (request) => {
      const body = parse(webhookBody, request.body);
      await bank.setWebhook(request.params.id, body.url);
      return { accountId: request.params.id, url: body.url };
    });

    // A unique deposit number that routes to the trust account and carries a reference.
    issuer.post("/virtual-accounts", async (request, reply) => {
      const body = parse(virtualAccountBody, request.body);
      const virtualAccount = await bank.createVirtualAccount(body.beneficiaryAccountId, body.reference);
      return reply.status(201).send({ virtualAccount });
    });

    // Pay out of the trust account. The Idempotency-Key header is mandatory.
    issuer.post("/payouts", async (request, reply) => {
      const body = parse(payoutBody, request.body);
      const idempotencyKey = header(request, "idempotency-key");
      if (!idempotencyKey) {
        throw new BankError(400, "idempotency_key_required", "Payouts need an Idempotency-Key header.");
      }
      await bank.requireTrustAccount(body.fromAccountId);
      if (body.toAccountId === EXTERNAL_WORLD_ID) {
        throw new BankError(422, "invalid_destination", "The external-world account cannot receive payouts.");
      }
      const { txn, replayed } = await bank.move({
        fromAccountId: body.fromAccountId,
        toAccountId: body.toAccountId,
        amountCents: body.amountCents,
        reference: body.reference,
        virtualAccountNumber: null,
        kind: "payout",
        idempotencyKey,
      });
      return reply.status(replayed ? 200 : 201).send({ txn });
    });

    // One transaction, as long as it touches a trust account. Lets the issuer confirm a webhook at source.
    issuer.get<{ Params: { id: string } }>("/transactions/:id", async (request) => {
      const txn = await bank.getTxn(request.params.id);
      const [from, to] = await Promise.all([bank.getAccountRow(txn.fromAccountId), bank.getAccountRow(txn.toAccountId)]);
      if (from.kind !== "trust" && to.kind !== "trust") {
        throw new BankError(404, "transaction_not_found", `Transaction ${request.params.id} does not exist.`);
      }
      return { txn };
    });

    // Confirmation of payee: does this account exist, and in whose name? No balance is disclosed.
    issuer.get<{ Params: { id: string } }>("/account-lookup/:id", async (request) => {
      const row = await bank.getAccountRow(request.params.id);
      if (row.kind !== "customer") {
        throw new BankError(404, "account_not_found", `Account ${request.params.id} does not exist.`);
      }
      return { accountId: row.id, ownerName: row.owner_name };
    });
  }, { prefix: "/v1" });

  await app.listen({ port: config.port, host: config.host });
  dispatcher.start();
  console.log(
    `${config.bankName} listening on http://${config.host}:${config.port} (database: ${db.kind}${ran.length ? `, migrations applied: ${ran.join(", ")}` : ""}; sandbox funding capped at ${config.sandboxFundDailyLimitCents} cents per account per 24h)`,
  );

  const shutdown = async () => {
    dispatcher.stop();
    await app.close().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(`Sandbox bank failed to start: ${(error as Error).message}`);
  process.exit(1);
});
