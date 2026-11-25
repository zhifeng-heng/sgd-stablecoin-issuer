/**
 * Partners: business customers that mint and redeem through the API (the Circle Mint model).
 * Created by an admin only. Creating one opens its sandbox bank account through the bank's API,
 * screens it (and its first wallet, if given) before answering, gives it a standing virtual account,
 * and issues an API key. The API key and the bank login are shown once; the key is stored as sha256.
 */
import crypto from "node:crypto";
import type { CreatePartnerBody, Partner, PartnerCredentials, SandboxLimits } from "../../../shared/api-v1.ts";
import type { Hex } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import type { CustomerRecord, Customers } from "./customers.ts";
import { Customers as CustomersClass, isUniqueViolation, parseWalletAddress } from "./customers.ts";
import type { Queryable } from "./db.ts";
import { HttpError, SanctionsUnavailableError } from "./errors.ts";
import type { FlowRunner } from "./runner.ts";
import { newId, sleep } from "./util.ts";

const KEY_PREFIX = "vsk_test_";

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export class Partners {
  constructor(
    private readonly app: App,
    private readonly runner: FlowRunner,
    private readonly customers: Customers,
  ) {}

  toPartner(customer: CustomerRecord): Partner {
    return {
      id: customer.id,
      name: customer.legalName,
      country: customer.country,
      status: customer.status,
      wallets: customer.wallets,
      bank: {
        bankName: this.app.config.bank.name,
        accountId: customer.bankAccountId,
        standingVirtualAccountNumber: customer.virtualAccountNumber,
      },
      limits: customer.limits,
      createdAt: customer.createdAt,
      createdVia: customer.createdVia,
      archivedAt: customer.archivedAt,
    };
  }

  async get(id: string): Promise<Partner> {
    return this.toPartner(await this.customers.get(id));
  }

  async list(): Promise<Partner[]> {
    return (await this.customers.list()).map((c) => this.toPartner(c));
  }

  /* ───────────── API keys ───────────── */

  /** Issues a new key and revokes every earlier one of this partner, in one transaction. */
  private async issueKey(customerId: string, q: Queryable): Promise<{ apiKey: string; prefix: string }> {
    const apiKey = `${KEY_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
    const prefix = apiKey.slice(0, KEY_PREFIX.length + 6);
    await q.query("UPDATE api_keys SET revoked_at = clock_timestamp() WHERE customer_id = $1 AND revoked_at IS NULL", [customerId]);
    await q.query("INSERT INTO api_keys (id, customer_id, prefix, key_hash) VALUES ($1, $2, $3, $4)", [
      newId("key"),
      customerId,
      prefix,
      sha256(apiKey),
    ]);
    return { apiKey, prefix };
  }

  async rotateKey(customerId: string): Promise<{ apiKey: string; prefix: string }> {
    await this.customers.get(customerId); // 404 for an unknown partner
    return this.app.db.tx((q) => this.issueKey(customerId, q));
  }

  /** The partner a presented API key belongs to, or null. A removed partner's keys open nothing. */
  async authenticate(apiKey: string): Promise<string | null> {
    if (!apiKey.startsWith(KEY_PREFIX) || apiKey.length > 200) return null;
    const { rows } = await this.app.db.query<{ customer_id: string }>(
      `SELECT k.customer_id FROM api_keys k JOIN customers c ON c.id = k.customer_id
       WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND c.archived_at IS NULL`,
      [sha256(apiKey)],
    );
    return rows[0]?.customer_id ?? null;
  }

  /* ───────────── Remove and restore ───────────── */

  /**
   * Removes a partner: its API keys stop working at once and it leaves the console's list. Nothing
   * is deleted: an issuer keeps its records, so its payments, ledger lines and events stay.
   */
  async archive(customerId: string): Promise<Partner> {
    await this.customers.get(customerId); // 404 for an unknown partner
    await this.app.db.tx(async (q) => {
      await q.query("UPDATE customers SET archived_at = clock_timestamp() WHERE id = $1 AND archived_at IS NULL", [customerId]);
      await q.query("UPDATE api_keys SET revoked_at = clock_timestamp() WHERE customer_id = $1 AND revoked_at IS NULL", [customerId]);
    });
    this.app.log(`partner ${customerId} removed: keys revoked, records kept`);
    return this.get(customerId);
  }

  /** Puts a removed partner back on the list. Its old keys stay off: rotate one to let it back in. */
  async restore(customerId: string): Promise<Partner> {
    await this.customers.get(customerId);
    await this.app.db.query("UPDATE customers SET archived_at = NULL WHERE id = $1", [customerId]);
    this.app.log(`partner ${customerId} restored`);
    return this.get(customerId);
  }

  /* ───────────── Create ───────────── */

  private limits(requested: Partial<SandboxLimits> | undefined): Partial<SandboxLimits> {
    const out: Partial<SandboxLimits> = {};
    if (requested?.maxOutstandingCents !== undefined) out.maxOutstandingCents = requested.maxOutstandingCents;
    if (requested?.maxFlowsPerDay !== undefined) out.maxFlowsPerDay = requested.maxFlowsPerDay;
    return out;
  }

  async create(body: CreatePartnerBody): Promise<PartnerCredentials> {
    const { app } = this;
    if (!app.sanctions.loaded) throw new SanctionsUnavailableError();
    const wallet: Hex | null = body.walletAddress ? parseWalletAddress(body.walletAddress) : null;
    if (wallet) {
      const taken = await app.db.query("SELECT 1 FROM customer_wallets WHERE lower(address) = lower($1) AND status <> 'blocked'", [wallet]);
      if (taken.rows.length > 0) throw new HttpError(409, "wallet_already_registered", `Wallet ${wallet} is already registered.`);
    }

    // The partner's own account at the sandbox bank, opened through the bank's API. Payouts land here.
    const { account, accountSecret } = await app.bank.openCustomerAccount(body.name);

    const id = newId("cus");
    try {
      await app.bus.transaction(async (uow) => {
        await uow.q.query(
          `INSERT INTO customers (id, legal_name, country, wallet_address, bank_account_id, status, limits, created_via)
           VALUES ($1, $2, $3, $4, $5, 'screening', $6::jsonb, 'admin')`,
          [id, body.name, body.country, wallet, account.id, JSON.stringify(this.limits(body.limits))],
        );
        if (wallet) {
          await uow.q.query("INSERT INTO customer_wallets (customer_id, address, status) VALUES ($1, $2, 'screening')", [id, wallet]);
        }
        await uow.emit("customer.created", null, { customer: CustomersClass.plain(await this.customers.get(id, uow.q)) });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, "wallet_already_registered", `Wallet ${wallet} is already registered.`);
      throw error;
    }

    // Screening completes before the answer. The background sweep also looks for customers in
    // `screening`; whoever starts first does it and the other waits for the outcome.
    let screened: CustomerRecord;
    try {
      screened = await this.runner.exclusive(
        `screening:${id}`,
        () => this.customers.screen(id),
        () => new HttpError(409, "busy", "screening already running"),
      );
    } catch (error) {
      if (!(error instanceof HttpError && error.code === "busy")) throw error;
      const deadline = Date.now() + 30_000;
      do {
        await sleep(200);
        screened = await this.customers.get(id);
      } while (screened.status === "screening" && Date.now() < deadline);
    }

    const { apiKey } = await app.db.tx((q) => this.issueKey(id, q));
    await app.bus.emit("partner.created", null, { partnerId: id, name: body.name });
    app.log(`partner ${id} (${body.name}) created: ${screened.status}`);
    return {
      partner: this.toPartner(await this.customers.get(id)),
      apiKey,
      bank: { baseUrl: app.config.bank.publicBaseUrl, accountId: account.id, accountSecret },
    };
  }
}
