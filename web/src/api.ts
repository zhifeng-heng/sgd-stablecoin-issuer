import type {
  ApiError,
  AppState,
  BankAccount,
  BankTransferBody,
  BankTxn,
  Cents,
  CreateCustomerBody,
  CreateRedemptionBody,
  Customer,
  EventMap,
  Hex,
  MintRequest,
  Redemption,
  SanctionsPage,
} from "../../shared/types";
import type {
  ApiRequestRecord,
  CreateMintBody,
  CreatePartnerBody,
  CreateRedemptionV1Body,
  CreateWalletBody,
  FlowView,
  MintView,
  Partner,
  PartnerCredentials,
  PartnerWallet,
  PresenterPartner,
  PublicConfig,
  StaffUser,
  WebhookDelivery,
  WebhookEndpoint,
} from "../../shared/api-v1";
import { uuid } from "./format";
import { clearStaff, getStaff } from "./session";

const env = import.meta.env;
const trimSlash = (url: string) => url.replace(/\/+$/, "");

export const ISSUER_URL: string = trimSlash(env.VITE_ISSUER_URL ?? "http://localhost:4000");
export const BANK_URL: string = trimSlash(env.VITE_BANK_URL ?? "http://localhost:4100");
/**
 * Where live streams connect. A browser allows six HTTP/1.1 connections per host across all its tabs
 * and windows. With the partner's screen and the issuer's open side by side, their streams alone can
 * hold all six, and then every other call waits for ever. So on a local demo (plain HTTP on
 * localhost) streams go to the same server under its other name, 127.0.0.1, which has six
 * connections of its own, and ordinary calls keep theirs. A hosted copy is on HTTP/2, where one
 * connection carries everything, and this changes nothing.
 */
export const STREAM_URL: string = ISSUER_URL.replace(/^http:\/\/localhost(?=[:/]|$)/, "http://127.0.0.1");
/** Local `npm run demo` only: the guided demo works without logins, using the tokens below. */
export const PRESENTER_MODE: boolean = env.VITE_PRESENTER_MODE === "1";
export const ADMIN_TOKEN: string = env.VITE_ADMIN_TOKEN ?? "";
/**
 * Local `npm run demo` on its own chain only: the control port that empties the whole demo, and this
 * run's token for it. Empty anywhere else, so the Reset button never appears on a hosted copy.
 */
export const RESET_URL: string = trimSlash(env.VITE_RESET_URL ?? "");
export const RESET_TOKEN: string = env.VITE_RESET_TOKEN ?? "";

/** The demo partner that demo data creates: everything a browser needs to act as it at once. */
export type DemoPartner = PresenterPartner;

/** One call to the running `npm run demo`'s control port, with this run's token. */
async function control<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: T & { message?: string } }> {
  if (!RESET_URL) throw new Error("This is only possible on a demo running on this computer.");
  let response: Response;
  try {
    response = await fetch(`${RESET_URL}${path}`, {
      method,
      headers: { "x-reset-token": RESET_TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("The demo on this computer is not answering. Is it still running?");
  }
  return { status: response.status, json: (await response.json().catch(() => ({}))) as T & { message?: string } };
}

/**
 * Empties everything, and with demoData loads the demo partner and its history straight after.
 * Resolves once the clean stack is up again, with the demo partner when one was loaded.
 */
export async function resetDemo(options: { demoData?: boolean } = {}): Promise<DemoPartner | null> {
  const { status, json } = await control<{ partner: DemoPartner | null }>("POST", "/reset", { demoData: options.demoData === true });
  if (status !== 200) throw new Error(json.message ?? `The reset failed (HTTP ${status}).`);
  return json.partner ?? null;
}

/** The demo partner already loaded, or null when there is none since the last reset. */
export async function fetchDemoPartner(): Promise<DemoPartner | null> {
  const { status, json } = await control<{ partner: DemoPartner }>("GET", "/demo-partner");
  if (status === 404) return null;
  if (status !== 200) throw new Error(json.message ?? `Could not ask for the demo partner (HTTP ${status}).`);
  return json.partner;
}

/** Loads demo data (about 15 seconds), or returns the demo partner if it is already there. */
export async function loadDemoData(): Promise<DemoPartner> {
  const { status, json } = await control<{ partner: DemoPartner }>("POST", "/seed");
  if (status !== 200) throw new Error(json.message ?? `Loading demo data failed (HTTP ${status}).`);
  return json.partner;
}

function readApproverTokens(): Record<string, string> {
  try {
    const parsed = JSON.parse(env.VITE_APPROVER_TOKENS ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
/** Presenter mode only: each officer's token, so one presenter can play both officers. */
export const APPROVER_TOKENS: Record<string, string> = PRESENTER_MODE ? readApproverTokens() : {};

/**
 * Local `npm run demo` only: the issuer's presenter code, so the sign-in pages offer one click per
 * login from the start. A hosted build has none; there the presenter types it once (presenter.ts).
 */
export const PRESENTER_CODE: string = env.VITE_PRESENTER_CODE ?? "";

export class ApiFailure extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

type CallInit = Omit<RequestInit, "body"> & { json?: unknown; headers?: Record<string, string> };

async function call<T>(base: string, path: string, init: CallInit = {}): Promise<T> {
  const { json, headers: given, ...rest } = init;
  const headers: Record<string, string> = { ...(given ?? {}) };
  let body: string | undefined;
  if ("json" in init) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json ?? {});
  }
  let res: Response;
  try {
    res = await fetch(base + path, { ...rest, headers, body });
  } catch {
    throw new ApiFailure("unreachable", `Could not reach ${base}. Is the service running?`, 0);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body, handled below */
  }
  if (!res.ok) {
    const err = parsed as Partial<ApiError> | null;
    throw new ApiFailure(err?.error ?? "http_error", err?.message ?? `${res.status} ${res.statusText}`, res.status);
  }
  return parsed as T;
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/* ───────────────────────── Staff and presenter auth ───────────────────────── */

/**
 * How a page proves who it is to the issuer's internal API: an officer's login, the local presenter,
 * or a guided-demo story (no login; power over its own partners only, key null until it has one).
 */
export type Auth = { kind: "staff"; token: string } | { kind: "presenter" } | { kind: "story"; key: string | null };

type Purpose = "read" | "admin" | { approver: string };

function authHeaders(auth: Auth, purpose: Purpose): Record<string, string> {
  if (auth.kind === "staff") return { authorization: `Bearer ${auth.token}` };
  if (auth.kind === "story") return auth.key ? { "x-story-key": auth.key } : {};
  if (typeof purpose === "object") return { "x-approver-token": APPROVER_TOKENS[purpose.approver] ?? "" };
  return ADMIN_TOKEN ? { "x-admin-token": ADMIN_TOKEN } : {};
}

export const authKey = (auth: Auth) =>
  auth.kind === "staff" ? `staff:${auth.token}` : auth.kind === "story" ? `story:${auth.key ?? "new"}` : "presenter";

export interface ApprovalQueue {
  mints: MintRequest[];
  redemptions: Redemption[];
}

/**
 * The issuer's internal API (/api), as staff or as the presenter. A 401 ends the staff session, but
 * only the one that was refused: a request still in flight with a login just switched away from (and
 * signed out) must not end the login that replaced it.
 */
export function issuerApi(auth: Auth) {
  const send = async <T>(path: string, purpose: Purpose, init: CallInit = {}): Promise<T> => {
    try {
      return await call<T>(ISSUER_URL, path, { ...init, headers: { ...authHeaders(auth, purpose), ...(init.headers ?? {}) } });
    } catch (e) {
      if (auth.kind === "staff" && e instanceof ApiFailure && e.status === 401 && getStaff()?.token === auth.token) clearStaff();
      throw e;
    }
  };
  const post = <T>(path: string, json: unknown, purpose: Purpose) => send<T>(path, purpose, { method: "POST", json });

  // With a staff login the approver comes from the session. The presenter and a guided-demo story
  // name the officer they act as in the body.
  const approverBody = (approverId: string | undefined, extra: Record<string, unknown> = {}) =>
    auth.kind !== "staff" && approverId ? { approverId, ...extra } : extra;
  const approverPurpose = (approverId: string | undefined): Purpose =>
    auth.kind === "presenter" && approverId ? { approver: approverId } : "read";

  return {
    auth,
    streamUrl: (since: number) =>
      auth.kind === "story"
        ? `${STREAM_URL}/api/story/stream?since=${since}` + (auth.key ? `&story=${encodeURIComponent(auth.key)}` : "")
        : `${STREAM_URL}/api/events/stream?since=${since}` + (auth.kind === "staff" ? `&access_token=${encodeURIComponent(auth.token)}` : ""),

    // A story sees the issuer-wide totals and only its own partners (services/issuer/src/story.ts).
    state: () => send<AppState>(auth.kind === "story" ? "/api/story/state" : "/api/state", "read"),
    me: () => send<{ user: StaffUser }>("/api/auth/me", "read"),
    logout: () => post<{ ok: true }>("/api/auth/logout", {}, "read"),

    /** With no story key yet, the answer carries a new one, once: keep it (session.ts) to go on. */
    createCustomer: (body: CreateCustomerBody) => post<{ customer: Customer; storyKey?: string }>("/api/customers", body, "admin"),
    sampleListedWallet: () => send<{ address: Hex; listedName: string }>("/api/sanctions/sample-listed-wallet", "read"),
    redeem: (body: CreateRedemptionBody) => post<{ redemption: Redemption }>("/api/redemptions", body, "admin"),

    approvals: () => send<ApprovalQueue>("/api/approvals", "read"),
    approveMint: (id: string, approverId?: string) =>
      post<{ mintRequest: MintRequest }>(`/api/mint-requests/${id}/approve`, approverBody(approverId), approverPurpose(approverId)),
    rejectMint: (id: string, reason: string, approverId?: string) =>
      post<{ mintRequest: MintRequest }>(
        `/api/mint-requests/${id}/reject`,
        approverBody(approverId, { reason }),
        approverPurpose(approverId),
      ),
    approveRedemption: (id: string, approverId?: string) =>
      post<{ redemption: Redemption }>(`/api/redemptions/${id}/approve`, approverBody(approverId), approverPurpose(approverId)),
    rejectRedemption: (id: string, reason: string, approverId?: string) =>
      post<{ redemption: Redemption }>(
        `/api/redemptions/${id}/reject`,
        approverBody(approverId, { reason }),
        approverPurpose(approverId),
      ),

    freeze: (address: Hex) => post<{ txHash: Hex }>("/api/controls/freeze", { address }, "admin"),
    unfreeze: (address: Hex) => post<{ txHash: Hex }>("/api/controls/unfreeze", { address }, "admin"),
    pause: () => post<{ txHash: Hex }>("/api/controls/pause", {}, "admin"),
    unpause: () => post<{ txHash: Hex }>("/api/controls/unpause", {}, "admin"),
    setAllowance: (allowanceCents: Cents) =>
      post<{ txHash: Hex }>("/api/controls/minter-allowance", { allowanceCents }, "admin"),
    unbackedMint: (amountCents: Cents) =>
      post<EventMap["guard.unbacked_mint.rejected"]>("/api/guards/unbacked-mint", { amountCents }, "admin"),

    partners: () => send<{ partners: Partner[] }>("/api/partners", "admin"),
    createPartner: (body: CreatePartnerBody) => post<PartnerCredentials>("/api/partners", body, "admin"),
    rotateKey: (id: string) => post<{ apiKey: string; prefix: string }>(`/api/partners/${id}/api-keys`, {}, "admin"),
    /** Off the list, its keys switched off; its records stay. Restore puts it back (with no working key). */
    archivePartner: (id: string) => post<{ partner: Partner }>(`/api/partners/${id}/archive`, {}, "admin"),
    restorePartner: (id: string) => post<{ partner: Partner }>(`/api/partners/${id}/restore`, {}, "admin"),
  };
}

export type IssuerApi = ReturnType<typeof issuerApi>;

export const staffAuth = {
  login: (username: string, password: string) =>
    call<{ token: string; user: StaffUser; expiresAt: string }>(ISSUER_URL, "/api/auth/login", {
      method: "POST",
      json: { username, password },
    }),
};

/**
 * The presenter kit: with the issuer's presenter code, the staff logins (signing in as any of them
 * needs no password) and the demo partner's credentials. See services/issuer/src/presenter.ts.
 */
export const presenterApi = (code: string) => {
  const headers = { "x-presenter-code": code };
  return {
    kit: () => call<{ logins: StaffUser[]; partner: DemoPartner | null }>(ISSUER_URL, "/api/presenter/kit", { headers }),
    login: (username: string) =>
      call<{ token: string; user: StaffUser; expiresAt: string }>(ISSUER_URL, "/api/presenter/login", { method: "POST", json: { username }, headers }),
  };
};

/** Whether this issuer has a presenter kit at all, so a sign-in page knows to offer the code's field. */
export const presenterKitOffered = () =>
  call<{ presenterKit?: boolean }>(ISSUER_URL, "/health")
    .then((h) => h.presenterKit === true)
    .catch(() => false);

/* ───────────────────────── Public, no login ───────────────────────── */

export const publicApi = {
  config: () => call<PublicConfig>(ISSUER_URL, "/v1/config"),
  flow: (id: string, t: string) =>
    call<FlowView>(ISSUER_URL, `/v1/flows/${encodeURIComponent(id)}?t=${encodeURIComponent(t)}`),
  flowStreamUrl: (id: string, t: string) =>
    `${STREAM_URL}/v1/flows/${encodeURIComponent(id)}/stream?t=${encodeURIComponent(t)}`,
  docsUrl: `${ISSUER_URL}/v1/docs`,
  openApiUrl: `${ISSUER_URL}/v1/openapi.json`,
  /** The sanctions list the issuer screens against, to look through. */
  sanctionsList: ({ q = "", crypto = false, offset = 0, limit = 40 }: { q?: string; crypto?: boolean; offset?: number; limit?: number }) =>
    call<SanctionsPage>(
      ISSUER_URL,
      `/api/sanctions/list?${new URLSearchParams({ q, crypto: crypto ? "1" : "0", offset: String(offset), limit: String(limit) })}`,
    ),
};

/* ───────────────────────── Partner API (/v1, Bearer API key) ───────────────────────── */

export interface ChainBalance {
  address: Hex;
  balanceCents: Cents;
  frozen: boolean;
}

export function partnerApi(apiKey: string) {
  const headers = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${apiKey}`, ...extra });
  const get = <T>(path: string) => call<T>(ISSUER_URL, path, { headers: headers() });
  const post = <T>(path: string, json: unknown) =>
    call<T>(ISSUER_URL, path, { method: "POST", json, headers: headers({ "idempotency-key": uuid() }) });

  return {
    streamUrl: `${STREAM_URL}/v1/events/stream`,
    streamHeaders: headers(),

    partner: () => get<{ partner: Partner }>("/v1/partner"),
    wallets: () => get<{ wallets: PartnerWallet[] }>("/v1/wallets"),
    createWallet: (body: CreateWalletBody) => post<{ wallet: PartnerWallet }>("/v1/wallets", body),
    mints: (limit = 50) => get<{ mints: MintView[] }>(`/v1/mints?limit=${limit}`),
    mint: (id: string) => get<{ mint: MintView }>(`/v1/mints/${encodeURIComponent(id)}`),
    createMint: (body: CreateMintBody) => post<{ mint: MintView }>("/v1/mints", body),
    redemptions: (limit = 50) => get<{ redemptions: Redemption[] }>(`/v1/redemptions?limit=${limit}`),
    createRedemption: (body: CreateRedemptionV1Body) => post<{ redemption: Redemption }>("/v1/redemptions", body),
    balances: () => get<{ wallets: ChainBalance[] }>("/v1/balances"),
    endpoints: () => get<{ endpoints: WebhookEndpoint[] }>("/v1/webhook-endpoints"),
    createEndpoint: (url: string) =>
      post<{ endpoint: WebhookEndpoint; secret: string }>("/v1/webhook-endpoints", { url }),
    deleteEndpoint: (id: string) =>
      call<{ ok: true }>(ISSUER_URL, `/v1/webhook-endpoints/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: headers(),
      }),
    deliveries: (limit = 50) => get<{ deliveries: WebhookDelivery[] }>(`/v1/webhook-deliveries?limit=${limit}`),
    requests: (limit = 50) => get<{ requests: ApiRequestRecord[] }>(`/v1/requests?limit=${limit}`),
  };
}

export type PartnerApi = ReturnType<typeof partnerApi>;

/* ───────────────────────── Sandbox bank, as the customer's own banking app ───────────────────────── */

export function bankApi(base: string = BANK_URL) {
  const root = trimSlash(base);
  return {
    openAccount: (ownerName: string) =>
      call<{ account: BankAccount; accountSecret: string }>(root, "/accounts", { method: "POST", json: { ownerName } }),
    fund: (id: string, secret: string, amountCents: Cents) =>
      call<{ account: BankAccount; txn: BankTxn }>(root, `/accounts/${id}/sandbox-fund`, {
        method: "POST",
        json: { amountCents },
        headers: { "x-account-secret": secret },
      }),
    account: (id: string, secret: string) =>
      call<{ account: BankAccount }>(root, `/accounts/${id}`, { headers: { "x-account-secret": secret } }),
    transfer: (secret: string, body: BankTransferBody) =>
      call<{ txn: BankTxn }>(root, "/transfers", { method: "POST", json: body, headers: { "x-account-secret": secret } }),
  };
}

export const bank = bankApi();
