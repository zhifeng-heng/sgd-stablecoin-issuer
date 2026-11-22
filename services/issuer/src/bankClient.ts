/**
 * The only way the issuer touches the bank: its HTTP API, authenticated with the bank API key.
 * Nothing here knows the bank is a sandbox, so this client is what gets re-pointed at a real bank.
 */
import type { BankAccount, BankTxn } from "../../../shared/types.ts";
import { HttpError, errorMessage } from "./errors.ts";

export class BankApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The bank could not be reached at all (as opposed to answering with an error). */
export class BankUnavailableError extends HttpError {
  constructor(detail: string) {
    super(502, "bank_unavailable", `The bank API could not be reached: ${detail}`);
  }
}

export interface BankVirtualAccount {
  number: string;
  beneficiaryAccountId: string;
  reference: string;
  createdAt: string;
}

export class BankClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new BankUnavailableError(errorMessage(error));
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new BankUnavailableError(`unexpected non-JSON answer (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const err = json as { error?: string; message?: string };
      throw new BankApiError(response.status, err.error ?? "bank_error", err.message ?? `HTTP ${response.status}`);
    }
    return json as T;
  }

  async health(): Promise<{ ok: boolean; name: string }> {
    return this.request("GET", "/health");
  }

  async openTrustAccount(ownerName: string): Promise<BankAccount> {
    return (await this.request<{ account: BankAccount }>("POST", "/v1/accounts", { ownerName })).account;
  }

  /**
   * Opens a customer account for a new partner through the bank's customer-side API, exactly as the
   * partner could itself. The account secret is the partner's bank login: handed over once, never stored.
   */
  async openCustomerAccount(ownerName: string): Promise<{ account: BankAccount; accountSecret: string }> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerName }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new BankUnavailableError(errorMessage(error));
    }
    const json = (await response.json().catch(() => ({}))) as { account?: BankAccount; accountSecret?: string; error?: string; message?: string };
    if (!response.ok || !json.account || !json.accountSecret) {
      throw new BankApiError(response.status, json.error ?? "bank_error", json.message ?? `HTTP ${response.status}`);
    }
    return { account: json.account, accountSecret: json.accountSecret };
  }

  /** Live balance of an account operated through the issuer API. */
  async getAccount(accountId: string): Promise<{ account: BankAccount; asOf: string }> {
    return this.request("GET", `/v1/accounts/${encodeURIComponent(accountId)}`);
  }

  async statement(accountId: string, limit = 50): Promise<{ account: BankAccount; transactions: BankTxn[] }> {
    return this.request("GET", `/v1/accounts/${encodeURIComponent(accountId)}/statement?limit=${limit}`);
  }

  async setWebhook(accountId: string, url: string): Promise<void> {
    await this.request("PUT", `/v1/accounts/${encodeURIComponent(accountId)}/webhook`, { url });
  }

  async createVirtualAccount(beneficiaryAccountId: string, reference: string): Promise<BankVirtualAccount> {
    return (
      await this.request<{ virtualAccount: BankVirtualAccount }>("POST", "/v1/virtual-accounts", {
        beneficiaryAccountId,
        reference,
      })
    ).virtualAccount;
  }

  /** Idempotent: the same key always yields the same bank transaction. */
  async payout(
    payout: { fromAccountId: string; toAccountId: string; amountCents: number; reference: string },
    idempotencyKey: string,
  ): Promise<BankTxn> {
    return (await this.request<{ txn: BankTxn }>("POST", "/v1/payouts", payout, { "idempotency-key": idempotencyKey })).txn;
  }

  async getTxn(txnId: string): Promise<BankTxn> {
    return (await this.request<{ txn: BankTxn }>("GET", `/v1/transactions/${encodeURIComponent(txnId)}`)).txn;
  }

  /** Confirmation of payee. Null when the bank has no such customer account. */
  async lookupAccount(accountId: string): Promise<{ accountId: string; ownerName: string } | null> {
    try {
      return await this.request("GET", `/v1/account-lookup/${encodeURIComponent(accountId)}`);
    } catch (error) {
      if (error instanceof BankApiError && error.status === 404) return null;
      throw error;
    }
  }
}
