/**
 * Customers and partners. A partner is a customer with API keys (partners.ts); both are the same
 * record, and every customer can hold several wallets, each screened on its own.
 *
 * Showroom onboarding (POST /api/customers): store the customer and its wallet as `screening`,
 * screen name and wallet against the OFAC SDN list in the background, then either activate (with a
 * unique virtual account created at the bank) or block.
 *
 * Wallet registration (POST /v1/wallets): screened before the response; only `active` wallets can
 * receive mints or redeem. Screening fails closed: without a loaded list nothing is registered.
 */
import { getAddress, isAddress } from "viem";
import type { PartnerWallet, SandboxLimits, WalletStatus } from "../../../shared/api-v1.ts";
import type { CreateCustomerBody, Customer, Hex, ScreeningResult } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import type { Queryable } from "./db.ts";
import { toIso } from "./db.ts";
import { HttpError, SanctionsUnavailableError } from "./errors.ts";
import type { FlowRunner } from "./runner.ts";
import { newId } from "./util.ts";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Hex;

interface CustomerRow {
  id: string;
  legal_name: string;
  country: string;
  wallet_address: string | null;
  bank_account_id: string;
  virtual_account_number: string | null;
  status: Customer["status"];
  screening: unknown;
  limits: unknown;
  created_via: "showroom" | "admin";
  created_at: unknown;
  archived_at: unknown;
}

interface WalletRow {
  customer_id: string;
  address: string;
  label: string | null;
  status: WalletStatus;
  screening: unknown;
  created_at: unknown;
}

/** Customer plus what the partner API needs but the shared Customer type does not carry. */
export interface CustomerRecord extends Customer {
  limits: SandboxLimits;
  createdVia: "showroom" | "admin";
  /** Removed from the console's list, its keys switched off; its records stay (006_partner_archive.sql). */
  archivedAt: string | null;
}

const COLUMNS =
  "id, legal_name, country, wallet_address, bank_account_id, virtual_account_number, status, screening, limits, created_via, created_at, archived_at";
const WALLET_COLUMNS = "customer_id, address, label, status, screening, created_at";

const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;

function toWallet(row: WalletRow): PartnerWallet {
  return {
    address: row.address as Hex,
    label: row.label,
    status: row.status,
    screening: json<ScreeningResult | null>(row.screening),
    createdAt: toIso(row.created_at),
  };
}

export function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === "23505";
}

export function parseWalletAddress(value: string): Hex {
  if (!isAddress(value, { strict: false })) {
    throw new HttpError(400, "invalid_wallet_address", "The wallet address is not a valid 0x address.");
  }
  return getAddress(value);
}

export class Customers {
  constructor(
    private readonly app: App,
    private readonly runner: FlowRunner,
  ) {}

  private limitsOf(row: CustomerRow): SandboxLimits {
    return { ...this.app.config.sandboxLimits, ...json<Partial<SandboxLimits>>(row.limits) };
  }

  private async hydrate(rows: CustomerRow[], q: Queryable): Promise<CustomerRecord[]> {
    if (rows.length === 0) return [];
    const wallets = await q.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM customer_wallets WHERE customer_id = ANY($1::text[]) ORDER BY seq`,
      [rows.map((r) => r.id)],
    );
    const byCustomer = new Map<string, PartnerWallet[]>();
    for (const w of wallets.rows) {
      const list = byCustomer.get(w.customer_id) ?? [];
      list.push(toWallet(w));
      byCustomer.set(w.customer_id, list);
    }
    return rows.map((row) => {
      const list = byCustomer.get(row.id) ?? [];
      return {
        id: row.id,
        legalName: row.legal_name,
        country: row.country,
        // The first registered wallet. A partner created without one shows the zero address until it registers one.
        walletAddress: (list[0]?.address ?? (row.wallet_address as Hex | null) ?? ZERO_ADDRESS) as Hex,
        wallets: list,
        bankAccountId: row.bank_account_id,
        virtualAccountNumber: row.virtual_account_number,
        status: row.status,
        screening: json<ScreeningResult | null>(row.screening),
        createdAt: toIso(row.created_at),
        limits: this.limitsOf(row),
        createdVia: row.created_via,
        archivedAt: row.archived_at ? toIso(row.archived_at) : null,
      };
    });
  }

  /** The shared Customer shape, without the internal extras. */
  static plain(customer: CustomerRecord): Customer {
    const { limits: _limits, createdVia: _createdVia, archivedAt: _archivedAt, ...rest } = customer;
    return rest;
  }

  async find(id: string, q: Queryable = this.app.db): Promise<CustomerRecord | null> {
    const { rows } = await q.query<CustomerRow>(`SELECT ${COLUMNS} FROM customers WHERE id = $1`, [id]);
    return (await this.hydrate(rows, q))[0] ?? null;
  }

  async get(id: string, q: Queryable = this.app.db): Promise<CustomerRecord> {
    const customer = await this.find(id, q);
    if (!customer) throw new HttpError(404, "customer_not_found", `Customer ${id} does not exist.`);
    return customer;
  }

  async findActiveByVirtualAccount(number: string, q: Queryable = this.app.db): Promise<CustomerRecord | null> {
    const { rows } = await q.query<CustomerRow>(
      `SELECT ${COLUMNS} FROM customers WHERE virtual_account_number = $1 AND status = 'active'`,
      [number],
    );
    return (await this.hydrate(rows, q))[0] ?? null;
  }

  /** Oldest first. */
  async list(): Promise<CustomerRecord[]> {
    const { rows } = await this.app.db.query<CustomerRow>(`SELECT ${COLUMNS} FROM customers ORDER BY created_at, id`);
    return this.hydrate(rows, this.app.db);
  }

  /* ───────────── Wallets ───────────── */

  async wallet(customerId: string, address: Hex, q: Queryable = this.app.db): Promise<PartnerWallet | null> {
    const { rows } = await q.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM customer_wallets WHERE customer_id = $1 AND lower(address) = lower($2) ORDER BY seq DESC LIMIT 1`,
      [customerId, address],
    );
    return rows[0] ? toWallet(rows[0]) : null;
  }

  /** The first wallet of a customer that is active, for deposits that arrive without a reference. */
  async firstActiveWallet(customerId: string, q: Queryable = this.app.db): Promise<PartnerWallet | null> {
    const { rows } = await q.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM customer_wallets WHERE customer_id = $1 AND status = 'active' ORDER BY seq LIMIT 1`,
      [customerId],
    );
    return rows[0] ? toWallet(rows[0]) : null;
  }

  /**
   * Registers and screens a wallet, before returning. A wallet on the list is stored as `blocked`
   * (the record is kept for audit) and can never receive a mint or redeem.
   */
  async registerWallet(customerId: string, rawAddress: string, label: string | null): Promise<PartnerWallet> {
    const customer = await this.get(customerId);
    if (customer.status !== "active") {
      throw new HttpError(403, "forbidden", `Partner ${customerId} is ${customer.status}; only an active partner can register wallets.`);
    }
    if (!this.app.sanctions.loaded) throw new SanctionsUnavailableError();
    const address = parseWalletAddress(rawAddress);

    try {
      await this.app.db.query(
        "INSERT INTO customer_wallets (customer_id, address, label, status) VALUES ($1, $2, $3, 'screening')",
        [customerId, address, label],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new HttpError(409, "wallet_already_registered", `Wallet ${address} is already registered.`);
      }
      throw error;
    }
    return this.screenWallet(customer, address);
  }

  /** Screens a wallet in `screening` and moves it to `active` or `blocked`, emitting the matching event. */
  private async screenWallet(customer: CustomerRecord, address: Hex): Promise<PartnerWallet> {
    // Throws while the list is unavailable; the wallet then stays in `screening` (never usable).
    const result = this.app.sanctions.screen(customer.legalName, address);
    const status: WalletStatus = result.outcome === "hit" ? "blocked" : "active";
    return this.app.bus.transaction(async (uow) => {
      await uow.q.query(
        "UPDATE customer_wallets SET status = $3, screening = $4::jsonb WHERE customer_id = $1 AND address = $2 AND status = 'screening'",
        [customer.id, address, status, JSON.stringify(result)],
      );
      const wallet = (await this.wallet(customer.id, address, uow.q)) as PartnerWallet;
      await uow.emit(status === "active" ? "wallet.activated" : "wallet.blocked", null, { partnerId: customer.id, wallet });
      if (status === "blocked") this.app.log(`wallet ${address} of ${customer.id} blocked by sanctions screening`);
      return wallet;
    });
  }

  /* ───────────── Showroom onboarding ───────────── */

  /**
   * `storyId`: a guided-demo story the customer belongs to, written with the row. `onCreated` runs
   * once the row exists and before screening starts, so a story's live stream can follow the new
   * customer's screening events (story.ts).
   */
  async create(body: CreateCustomerBody, options: { storyId?: string; onCreated?: (id: string) => void } = {}): Promise<Customer> {
    // Fail closed: without a sanctions list nobody is onboarded.
    if (!this.app.sanctions.loaded) throw new SanctionsUnavailableError();
    const walletAddress = parseWalletAddress(body.walletAddress);

    // Confirmation of payee: redemption payouts will go to this account, so it has to exist.
    const payee = await this.app.bank.lookupAccount(body.bankAccountId);
    if (!payee) {
      throw new HttpError(422, "unknown_bank_account", `The bank has no customer account ${body.bankAccountId}.`);
    }

    const id = newId("cus");
    let customer: Customer;
    try {
      customer = await this.app.bus.transaction(async (uow) => {
        await uow.q.query(
          `INSERT INTO customers (id, legal_name, country, wallet_address, bank_account_id, status, created_via, story_id)
           VALUES ($1, $2, $3, $4, $5, 'screening', 'showroom', $6)`,
          [id, body.legalName, body.country, walletAddress, body.bankAccountId, options.storyId ?? null],
        );
        await uow.q.query(
          "INSERT INTO customer_wallets (customer_id, address, status) VALUES ($1, $2, 'screening')",
          [id, walletAddress],
        );
        const created = Customers.plain(await this.get(id, uow.q));
        await uow.emit("customer.created", null, { customer: created });
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new HttpError(409, "wallet_already_registered", `Wallet ${walletAddress} already belongs to a customer.`);
      }
      throw error;
    }

    options.onCreated?.(id);
    this.kickScreening(id);
    return customer;
  }

  kickScreening(id: string, fromSweep = false): void {
    this.runner.kick(`screening:${id}`, async () => void (await this.screen(id)), fromSweep);
  }

  /** Runs screening for a customer in `screening` and moves them to `active` or `blocked`. */
  async screen(id: string): Promise<CustomerRecord> {
    const customer = await this.get(id);
    if (customer.status !== "screening") return customer;
    const firstWallet = customer.wallets[0]?.address ?? null;

    // Throws while the list is unavailable; the customer then stays in `screening` and is retried.
    const result = this.app.sanctions.screen(customer.legalName, firstWallet ?? ZERO_ADDRESS);

    await this.app.bus.transaction(async (uow) => {
      await uow.q.query("UPDATE customers SET screening = $2::jsonb WHERE id = $1", [id, JSON.stringify(result)]);
      if (firstWallet) {
        await uow.q.query(
          "UPDATE customer_wallets SET screening = $3::jsonb WHERE customer_id = $1 AND address = $2 AND status = 'screening'",
          [id, firstWallet, JSON.stringify(result)],
        );
      }
      await uow.emit("screening.completed", null, { customerId: id, result });
    });

    if (result.outcome === "hit") {
      await this.app.bus.transaction(async (uow) => {
        await uow.q.query("UPDATE customers SET status = 'blocked' WHERE id = $1 AND status = 'screening'", [id]);
        await uow.q.query("UPDATE customer_wallets SET status = 'blocked' WHERE customer_id = $1 AND status = 'screening'", [id]);
        await uow.emit("customer.blocked", null, { customer: Customers.plain(await this.get(id, uow.q)) });
        if (firstWallet) {
          const wallet = (await this.wallet(id, firstWallet, uow.q)) as PartnerWallet;
          await uow.emit("wallet.blocked", null, { partnerId: id, wallet });
        }
      });
      this.app.log(`customer ${id} blocked by sanctions screening`);
      return this.get(id);
    }

    // A deposit number of the customer's own, routing to the trust account, created at the bank through its API.
    const virtualAccount = await this.app.bank.createVirtualAccount(this.app.trustAccountId, `customer:${id}`);
    await this.app.bus.transaction(async (uow) => {
      await uow.q.query(
        "UPDATE customers SET status = 'active', virtual_account_number = $2 WHERE id = $1 AND status = 'screening'",
        [id, virtualAccount.number],
      );
      await uow.q.query("UPDATE customer_wallets SET status = 'active' WHERE customer_id = $1 AND status = 'screening'", [id]);
      await uow.emit("customer.activated", null, { customer: Customers.plain(await this.get(id, uow.q)) });
      if (firstWallet) {
        const wallet = (await this.wallet(id, firstWallet, uow.q)) as PartnerWallet;
        await uow.emit("wallet.activated", null, { partnerId: id, wallet });
      }
    });
    this.app.log(`customer ${id} activated with virtual account ${virtualAccount.number}`);
    return this.get(id);
  }

  /** Customers left in `screening` (restart, or list unavailable at the time). */
  async sweep(): Promise<void> {
    const { rows } = await this.app.db.query<{ id: string }>("SELECT id FROM customers WHERE status = 'screening'");
    for (const row of rows) this.kickScreening(row.id, true);
  }
}
