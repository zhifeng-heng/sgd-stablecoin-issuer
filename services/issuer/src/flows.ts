/**
 * The flow tracker's data. A FlowView is derived on every request from what is persisted: the flow's
 * own record, its events, the partner API calls tied to it, and its webhook deliveries. Nothing in it
 * is stored separately and nothing is invented: every message in the swim-lane view comes from one
 * persisted event (its seq), and every reference is a real hash, block, bank transaction or id.
 */
import type {
  Actor,
  ApiRequestRecord,
  FlowMessage,
  FlowStep,
  FlowView,
  IssuanceStepKey,
  Lane,
  RedemptionStepKey,
  StepRef,
  StepState,
  WebhookDelivery,
} from "../../../shared/api-v1.ts";
import type { CheckResult, DemoEvent, EventMap, Hex, LedgerEntry, MintRequest, Reconciliation, Redemption } from "../../../shared/types.ts";
import type { ApiLog } from "./apiLog.ts";
import type { App } from "./app.ts";
import type { CustomerRecord, Customers } from "./customers.ts";
import { toInt, toIso } from "./db.ts";
import { HttpError } from "./errors.ts";
import { ACCOUNT } from "./ledger.ts";
import type { MintRow, Mints } from "./mints.ts";
import { formatSgd } from "./money.ts";
import type { PartnerWebhooks } from "./partnerWebhooks.ts";
import type { RedemptionRow, Redemptions } from "./redemptions.ts";

type Ev<K extends DemoEvent["type"]> = Extract<DemoEvent, { type: K }>;

const ISSUANCE_TITLES: Record<IssuanceStepKey, string> = {
  requested: "Partner asks to mint",
  funds: "Money arrives at the bank",
  checks: "Automatic checks",
  approval: "Approval",
  attestation: "Proof of cash posted on-chain",
  mint: "Coins created on-chain",
  delivered: "Books balanced, partner notified",
};

const REDEMPTION_TITLES: Record<RedemptionStepKey, string> = {
  requested: "Partner asks to redeem",
  checks: "Automatic checks",
  collect: "Coins collected and held",
  approval: "Treasury approval",
  burn: "Coins destroyed on-chain",
  payout: "Cash paid to the partner's bank",
  settled: "Proof of cash updated, books balanced",
};

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const optIso = (value: unknown) => (value === null || value === undefined ? null : toIso(value));

function step(key: IssuanceStepKey | RedemptionStepKey, title: string, partial: Partial<FlowStep>): FlowStep {
  return {
    key,
    title,
    state: "pending",
    startedAt: null,
    finishedAt: null,
    actor: null,
    detail: null,
    waitingFor: null,
    checks: null,
    refs: [],
    ...partial,
  };
}

/** Once a flow has stopped short of the end, the steps after the one that stopped are skipped. */
function closeOut(steps: FlowStep[], final: boolean): FlowStep[] {
  if (!final) return steps;
  let stopped = false;
  for (const s of steps) {
    if (stopped && (s.state === "pending" || s.state === "active" || s.state === "waiting")) s.state = "skipped";
    if (s.state === "failed") stopped = true;
  }
  return steps;
}

export class Flows {
  constructor(
    private readonly app: App,
    private readonly mints: Mints,
    private readonly redemptions: Redemptions,
    private readonly customers: Customers,
    private readonly webhooks: PartnerWebhooks,
    private readonly apiLog: ApiLog,
  ) {}

  /* ───────────── Refs and actors ───────────── */

  private txRef(label: string, hash: Hex | null | undefined): StepRef[] {
    if (!hash) return [];
    const base = this.app.config.chain.explorerTxUrl;
    return [{ kind: "tx", label, value: hash, url: base ? `${base}${hash}` : null }];
  }

  private blockRef(number: number | null | undefined): StepRef[] {
    if (number === null || number === undefined) return [];
    const base = this.app.config.chain.explorerTxUrl;
    const url = base && /\/tx\/$/.test(base) ? `${base.replace(/\/tx\/$/, "/block/")}${number}` : null;
    return [{ kind: "block", label: `Block ${number.toLocaleString("en-US")}`, value: String(number), url }];
  }

  private bankRef(label: string, id: string | null | undefined): StepRef[] {
    return id ? [{ kind: "bank_txn", label, value: id, url: null }] : [];
  }

  private ledgerRef(entry: LedgerEntry | undefined): StepRef[] {
    return entry ? [{ kind: "ledger_entry", label: "Ledger entry", value: entry.id, url: null }] : [];
  }

  private apiRef(record: ApiRequestRecord | null): StepRef[] {
    return record ? [{ kind: "api_request", label: `${record.method} ${record.path}`, value: record.id, url: null }] : [];
  }

  private webhookRefs(deliveries: WebhookDelivery[], types: string[]): StepRef[] {
    return deliveries
      .filter((d) => types.includes(d.eventType))
      .map((d) => ({ kind: "webhook" as const, label: `Webhook ${d.eventType}`, value: d.id, url: null }));
  }

  private actors(customer: CustomerRecord) {
    const { config } = this.app;
    return {
      partner: { kind: "partner", label: customer.legalName } as Actor,
      bank: { kind: "bank", label: config.bank.name } as Actor,
      issuer: { kind: "issuer", label: config.token.issuerName } as Actor,
      chain: { kind: "chain", label: config.chain.name } as Actor,
      wallet: (address: string) => ({ kind: "wallet", label: short(address) }) as Actor,
      officers: (labels: string[]) => ({ kind: "officer", label: labels.join(" and ") }) as Actor,
      policy: (label: string) => ({ kind: "policy", label }) as Actor,
    };
  }

  private notifiedSentence(deliveries: WebhookDelivery[], type: string): string {
    const relevant = deliveries.filter((d) => d.eventType === type);
    if (relevant.length === 0) return "No webhook endpoint is registered, so the result is available from the API.";
    if (relevant.every((d) => d.deliveredAt)) return `Partner notified by webhook (${type}).`;
    if (relevant.some((d) => d.deliveredAt)) return `Webhook ${type} delivered to some endpoints, still retrying the others.`;
    return `Webhook ${type} is being delivered (attempt ${Math.max(...relevant.map((d) => d.attempts))} so far).`;
  }

  /* ───────────── Access ───────────── */

  /** The FlowView behind a tracking link. Unknown id and wrong token are the same 404. */
  async view(id: string, token: string | undefined): Promise<FlowView> {
    if (!this.app.tracking.verify(id, token)) throw new HttpError(404, "not_found", "No such flow.");
    const view = await this.build(id);
    if (!view) throw new HttpError(404, "not_found", "No such flow.");
    return view;
  }

  /** Same check as `view`, without building it (for the stream). */
  async exists(id: string, token: string | undefined): Promise<boolean> {
    if (!this.app.tracking.verify(id, token)) return false;
    const { rows } = await this.app.db.query("SELECT 1 FROM mint_requests WHERE id = $1 UNION ALL SELECT 1 FROM redemptions WHERE id = $1", [id]);
    return rows.length > 0;
  }

  async build(id: string): Promise<FlowView | null> {
    const kind = await this.app.db.query<{ kind: string }>(
      "SELECT 'issuance' AS kind FROM mint_requests WHERE id = $1 UNION ALL SELECT 'redemption' FROM redemptions WHERE id = $1",
      [id],
    );
    if (!kind.rows[0]) return null;
    return kind.rows[0].kind === "issuance" ? this.issuance(id) : this.redemption(id);
  }

  /* ───────────── Messages (swim lanes) ───────────── */

  private messages(
    events: DemoEvent[],
    ctx: { amountCents: number; symbol: string; approvals: { approverId: string; approverLabel: string }[]; reference: string | null; fundsTxnAt: string | null; permitTxHash: Hex | null; createdVia: string },
  ): FlowMessage[] {
    const out: (FlowMessage & { order: number })[] = [];
    let order = 0;
    const push = (event: DemoEvent, from: Lane, to: Lane, label: string, ref: StepRef | null, at = event.at) =>
      out.push({ seq: event.seq, at, from, to, label, ref, order: order++ });
    const tx = (label: string, hash: Hex | null | undefined) => this.txRef(label, hash)[0] ?? null;
    let approvalIndex = 0;
    // Token amounts carry the symbol, not a currency sign: "+50,000.00 VSGD".
    const coins = (cents: number) => `${formatSgd(cents).replace(/^S\$/, "")} ${ctx.symbol}`;
    // One arrow per webhook, not per attempt: drawn at its first attempt, labelled with its latest outcome.
    const latestDelivery = new Map<string, WebhookDelivery>();
    for (const e of events) {
      if (e.type === "webhook.delivered" || e.type === "webhook.failed") {
        const d = (e as Ev<"webhook.delivered">).data.delivery;
        latestDelivery.set(d.id, d);
      }
    }
    const drawnDeliveries = new Set<string>();

    for (const event of events) {
      switch (event.type) {
        case "api.request": {
          const r = (event as Ev<"api.request">).data.request;
          push(event, "partner", "issuer", `${r.method} ${r.path}`, this.apiRef(r)[0], r.at);
          break;
        }
        case "bank.deposit.received": {
          const d = (event as Ev<"bank.deposit.received">).data;
          push(event, "partner", "bank", `Bank transfer ${formatSgd(d.amountCents)}${ctx.reference ? ` (ref ${ctx.reference})` : ""}`, this.bankRef("Bank transaction", d.bankTxnId)[0], ctx.fundsTxnAt ?? event.at);
          push(event, "bank", "issuer", "Bank notice (signed)", this.bankRef("Bank transaction", d.bankTxnId)[0]);
          break;
        }
        case "ledger.posted": {
          const entry = (event as Ev<"ledger.posted">).data.entry;
          const credit = entry.lines.find((l) => l.creditCents > 0);
          const debit = entry.lines.find((l) => l.debitCents > 0);
          const amount = credit?.creditCents ?? 0;
          // Money that arrived without matching an open request, or left again as a refund or return.
          if (debit?.accountCode === ACCOUNT.RESERVE_CASH && credit?.accountCode === ACCOUNT.UNALLOCATED) {
            push(event, "partner", "bank", `Bank transfer ${formatSgd(amount)}${ctx.reference ? ` (ref ${ctx.reference})` : ""}`, null);
            push(event, "bank", "issuer", "Bank notice (signed)", null);
          }
          push(event, "issuer", "issuer", `Ledger: ${debit?.accountName ?? "?"} / ${credit?.accountName ?? "?"}`, this.ledgerRef(entry)[0]);
          if (credit?.accountCode === ACCOUNT.RESERVE_CASH && (debit?.accountCode === ACCOUNT.MINT_PENDING || debit?.accountCode === ACCOUNT.UNALLOCATED)) {
            push(event, "issuer", "bank", `${debit.accountCode === ACCOUNT.MINT_PENDING ? "Refund" : "Return"} ${formatSgd(amount)} to the sender`, null);
          }
          break;
        }
        case "mint.approval.recorded":
        case "redeem.approval.recorded": {
          const d = event.data as EventMap["mint.approval.recorded"] | EventMap["redeem.approval.recorded"];
          const label = ctx.approvals[approvalIndex++]?.approverLabel ?? d.approverId;
          if (d.approverId === "policy") push(event, "issuer", "issuer", `Approved by rule: ${label}`, null);
          else push(event, "officers", "issuer", `Approval: ${label}`, null);
          break;
        }
        case "attestation.confirmed": {
          const d = (event as Ev<"attestation.confirmed">).data;
          push(event, "issuer", "chain", `attestReserves(${formatSgd(d.attestedReservesCents)})`, tx("Attestation transaction", d.txHash));
          break;
        }
        case "mint.tx.submitted": {
          const d = (event as Ev<"mint.tx.submitted">).data;
          push(event, "issuer", "chain", "mint() tx", tx("Mint transaction", d.txHash));
          break;
        }
        case "mint.tx.confirmed": {
          const d = (event as Ev<"mint.tx.confirmed">).data;
          push(event, "chain", "wallet", `+${coins(ctx.amountCents)}`, tx("Mint transaction", d.txHash));
          break;
        }
        case "redeem.requested":
          if (ctx.createdVia === "showroom") push(event, "wallet", "issuer", "Signed permit", null);
          break;
        case "redeem.tokens.received": {
          const d = (event as Ev<"redeem.tokens.received">).data;
          if (ctx.permitTxHash) push(event, "issuer", "chain", "permit() tx", tx("Permit transaction", ctx.permitTxHash));
          push(event, "issuer", "chain", "transferFrom() tx", tx("Collect transaction", d.txHash));
          push(event, "wallet", "issuer", `${coins(d.amountCents)} held by the issuer`, tx("Collect transaction", d.txHash));
          break;
        }
        case "redeem.burn.confirmed": {
          const d = (event as Ev<"redeem.burn.confirmed">).data;
          push(event, "issuer", "chain", "burn() tx", tx("Burn transaction", d.txHash));
          break;
        }
        case "redeem.payout.sent": {
          const d = (event as Ev<"redeem.payout.sent">).data;
          push(event, "issuer", "bank", `Payout ${formatSgd(d.amountCents)}`, this.bankRef("Bank transaction", d.bankTxnId)[0]);
          push(event, "bank", "partner", `${formatSgd(d.amountCents)} credited`, this.bankRef("Bank transaction", d.bankTxnId)[0]);
          break;
        }
        case "redeem.rejected": {
          const d = (event as Ev<"redeem.rejected">).data;
          push(event, "issuer", "chain", "transfer() back to the wallet", tx("Return transaction", d.returnTxHash));
          push(event, "chain", "wallet", `${coins(ctx.amountCents)} returned`, tx("Return transaction", d.returnTxHash));
          break;
        }
        case "webhook.delivered":
        case "webhook.failed": {
          const first = (event as Ev<"webhook.delivered">).data.delivery;
          if (drawnDeliveries.has(first.id)) break;
          drawnDeliveries.add(first.id);
          const d = latestDelivery.get(first.id) ?? first;
          const outcome = d.deliveredAt
            ? d.attempts > 1
              ? ` (delivered on attempt ${d.attempts})`
              : ""
            : ` (not delivered yet: ${d.lastError ?? `HTTP ${d.lastStatusCode}`}; ${d.attempts} attempt${d.attempts === 1 ? "" : "s"})`;
          push(event, "issuer", "partner", `Webhook ${d.eventType}${outcome}`, {
            kind: "webhook",
            label: `Webhook ${d.eventType}`,
            value: d.id,
            url: null,
          });
          break;
        }
        default:
          break;
      }
    }
    out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order));
    return out.map(({ order: _order, ...m }) => m);
  }

  private find<K extends DemoEvent["type"]>(events: DemoEvent[], type: K, predicate: (e: Ev<K>) => boolean = () => true): Ev<K> | undefined {
    return events.find((e) => e.type === type && predicate(e as Ev<K>)) as Ev<K> | undefined;
  }

  private findLast<K extends DemoEvent["type"]>(events: DemoEvent[], type: K): Ev<K> | undefined {
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === type) return events[i] as Ev<K>;
    return undefined;
  }

  private common(customer: CustomerRecord) {
    const { config } = this.app;
    return {
      partner: { id: customer.id, name: customer.legalName },
      token: { symbol: config.token.symbol, name: config.token.name },
      chain: { name: config.chain.name, explorerTxUrl: config.chain.explorerTxUrl, isLocalDevnet: config.chain.isLocalDevnet },
    };
  }

  /* ───────────── Issuance ───────────── */

  private async issuance(id: string): Promise<FlowView> {
    const { config } = this.app;
    const row: MintRow = await this.mints.row(id);
    const mint: MintRequest = await this.mints.get(id);
    const view = await this.mints.view(id);
    const customer = await this.customers.get(row.customer_id);
    const [events, request, deliveries, returned] = await Promise.all([
      this.app.bus.ofFlow(id),
      this.apiLog.creatorOf(id),
      this.webhooks.ofFlow(id),
      this.mints.returnedDeposits(id),
    ]);
    const a = this.actors(customer);
    const sgd = formatSgd(mint.amountCents);
    const symbol = config.token.symbol;
    const final = ["completed", "rejected", "failed", "expired"].includes(mint.status);

    const evDeposit = this.find(events, "bank.deposit.received");
    const evChecks = this.find(events, "mint.checks.completed");
    const evAwaiting = this.find(events, "mint.awaiting_approval");
    const evAttest = this.find(events, "attestation.confirmed", (e) => e.data.mintRequestId === id);
    const evSubmitted = this.find(events, "mint.tx.submitted");
    const evConfirmed = this.find(events, "mint.tx.confirmed");
    const evCompleted = this.find(events, "mint.completed");
    const evFailed = this.find(events, "mint.failed");
    const evRecon = this.findLast(events, "recon.completed");
    const ledger = events.filter((e): e is Ev<"ledger.posted"> => e.type === "ledger.posted").map((e) => e.data.entry);
    const depositEntry = ledger.find((e) => e.lines.some((l) => l.accountCode === ACCOUNT.MINT_PENDING && l.creditCents > 0));
    const mintEntry = ledger.find((e) => e.lines.some((l) => l.accountCode === ACCOUNT.TOKENS_OUTSTANDING && l.creditCents > 0));
    const refundTxn = await this.mints.refundTxnId(id);
    const refundSentence = refundTxn ? ` The deposit was refunded to the sender (bank transaction ${refundTxn}).` : mint.status === "rejected" || mint.status === "failed" ? " The deposit is being refunded." : "";
    const approvalsDone = mint.approvals.length >= mint.requiredApprovals && mint.approvals.length > 0;
    const lastApprovalAt = mint.approvals.at(-1)?.at ?? null;

    /* requested */
    const requested =
      row.created_via === "api"
        ? step("requested", ISSUANCE_TITLES.requested, {
            state: "done",
            startedAt: mint.createdAt,
            finishedAt: mint.createdAt,
            actor: a.partner,
            detail: `${customer.legalName} asked through the API to mint ${formatSgd(mint.requestedAmountCents ?? mint.amountCents)} to ${short(mint.walletAddress)}, paying with reference ${mint.reference}.`,
            refs: this.apiRef(request),
          })
        : step("requested", ISSUANCE_TITLES.requested, {
            state: "skipped",
            detail: "No mint intent: the money arrived at the standing deposit account without a reference, so it mints to the first active wallet.",
          });

    /* funds */
    let funds: FlowStep;
    if (evDeposit) {
      const differs = mint.requestedAmountCents !== null && mint.requestedAmountCents !== mint.amountCents;
      funds = step("funds", ISSUANCE_TITLES.funds, {
        state: "done",
        startedAt: row.created_via === "api" ? mint.createdAt : optIso(row.funds_txn_at),
        finishedAt: evDeposit.at,
        actor: a.bank,
        detail: `${sgd} arrived in the trust account (bank transaction ${evDeposit.data.bankTxnId}); the bank's signed notice was verified and the transaction confirmed with the bank.${
          differs ? ` ${formatSgd(mint.requestedAmountCents as number)} was asked for; what arrived is what is minted.` : ""
        }`,
        refs: [...this.bankRef("Bank transaction", evDeposit.data.bankTxnId), ...this.ledgerRef(depositEntry)],
      });
    } else if (mint.status === "awaiting_funds") {
      const di = view.depositInstructions;
      funds = step("funds", ISSUANCE_TITLES.funds, {
        state: "waiting",
        startedAt: mint.createdAt,
        actor: a.partner,
        detail: "Waiting for the partner's bank transfer.",
        waitingFor: di
          ? `A bank transfer of ${formatSgd(di.amountCents)} to virtual account ${di.virtualAccountNumber} at ${di.bankName}, quoting reference ${di.reference}, before ${di.expiresAt}.`
          : "The partner's bank transfer.",
      });
    } else {
      const late = returned.map((r) => `A later payment of ${formatSgd(r.amountCents)} quoting this reference was ${r.returnBankTxnId ? `returned to the sender (bank transaction ${r.returnBankTxnId})` : "received and is being returned to the sender"}.`);
      funds = step("funds", ISSUANCE_TITLES.funds, {
        state: "failed",
        startedAt: mint.createdAt,
        finishedAt: optIso(row.expired_at),
        actor: a.partner,
        detail: [`No payment arrived before ${mint.expiresAt}; the request expired.`, ...late].join(" "),
        refs: returned.flatMap((r) => [...this.bankRef("Late payment", r.bankTxnId), ...this.bankRef("Returned to sender", r.returnBankTxnId)]),
      });
    }

    /* checks */
    let checks: FlowStep;
    if (evChecks) {
      const failedNames = evChecks.data.checks.filter((c) => !c.ok).map((c) => c.name);
      checks = step("checks", ISSUANCE_TITLES.checks, {
        state: evChecks.data.passed ? "done" : "failed",
        startedAt: evDeposit?.at ?? null,
        finishedAt: evChecks.at,
        actor: a.issuer,
        checks: evChecks.data.checks,
        detail: evChecks.data.passed
          ? `All ${evChecks.data.checks.length} automatic checks passed.`
          : `Failed: ${failedNames.join(", ")}.${refundSentence}`,
        refs: !evChecks.data.passed ? this.bankRef("Refund", refundTxn) : [],
      });
    } else if (mint.status === "funds_received") {
      checks = step("checks", ISSUANCE_TITLES.checks, { state: "active", startedAt: evDeposit?.at ?? null, actor: a.issuer, detail: "Running the automatic checks." });
    } else {
      checks = step("checks", ISSUANCE_TITLES.checks, {});
    }

    /* approval */
    let approval: FlowStep;
    const officerLabels = mint.approvals.filter((r) => r.approverId !== "policy").map((r) => r.approverLabel);
    if (mint.approvalMode === "policy" && approvalsDone) {
      const rule = mint.approvals[0];
      approval = step("approval", "Approved by policy", {
        state: "done",
        startedAt: evChecks?.at ?? rule.at,
        finishedAt: rule.at,
        actor: a.policy(rule.approverLabel),
        detail: `Approved by a written policy rule, not a person: ${sgd} is at or below ${formatSgd(config.policy.autoApproveMaxCents)}.`,
      });
    } else if (mint.approvalMode === "officers" && approvalsDone) {
      approval = step("approval", "Officers approve", {
        state: "done",
        startedAt: evAwaiting?.at ?? null,
        finishedAt: lastApprovalAt,
        actor: a.officers(officerLabels),
        detail: `Approved by ${officerLabels.join(" and ")}${mint.requiredApprovals === 2 ? ": two different people, as required above " + formatSgd(config.policy.dualApprovalThresholdCents) : ""}.`,
      });
    } else if (mint.status === "awaiting_approval" && !row.pending_refund) {
      approval = step("approval", "Officers approve", {
        state: "waiting",
        startedAt: evAwaiting?.at ?? null,
        actor: officerLabels.length ? a.officers(officerLabels) : null,
        detail: `${mint.approvals.length} of ${mint.requiredApprovals} approval${mint.requiredApprovals === 1 ? "" : "s"} recorded.`,
        waitingFor:
          mint.requiredApprovals === 2
            ? `Two different officers (${mint.approvals.length} of 2 approved so far), because ${sgd} is above ${formatSgd(config.policy.dualApprovalThresholdCents)}.`
            : "One officer (treasury or compliance).",
      });
    } else if (mint.status === "rejected" && evChecks?.data.passed) {
      const by = /^Rejected by (.+?): /.exec(mint.failureReason ?? "")?.[1];
      approval = step("approval", "Officers approve", {
        state: "failed",
        startedAt: evAwaiting?.at ?? null,
        finishedAt: mint.completedAt,
        actor: by ? a.officers([by]) : null,
        detail: `${mint.failureReason ?? "Rejected."}${refundSentence}`,
        refs: this.bankRef("Refund", refundTxn),
      });
    } else {
      approval = step("approval", "Approval", {});
    }

    /* attestation */
    let attestation: FlowStep;
    if (evAttest) {
      attestation = step("attestation", ISSUANCE_TITLES.attestation, {
        state: "done",
        startedAt: lastApprovalAt,
        finishedAt: evAttest.at,
        actor: { kind: "issuer", label: "Attestor key" },
        detail: `The attestor key read ${formatSgd(evAttest.data.bankBalanceCents)} from the bank and posted it on-chain in block ${evAttest.data.blockNumber.toLocaleString("en-US")}.`,
        refs: [...this.txRef("Attestation transaction", evAttest.data.txHash), ...this.blockRef(evAttest.data.blockNumber)],
      });
    } else if (mint.status === "approved" || mint.status === "attesting") {
      attestation = step("attestation", ISSUANCE_TITLES.attestation, {
        state: "active",
        startedAt: lastApprovalAt,
        actor: { kind: "issuer", label: "Attestor key" },
        detail: row.attestation_tx_hash
          ? `Attestation sent; waiting for ${config.chain.confirmations} confirmation${config.chain.confirmations === 1 ? "" : "s"}.`
          : "Reading the bank balance to post it on-chain.",
        refs: this.txRef("Attestation transaction", row.attestation_tx_hash),
      });
    } else if (mint.status === "failed" && !evAttest) {
      attestation = step("attestation", ISSUANCE_TITLES.attestation, {
        state: "failed",
        finishedAt: evFailed?.at ?? null,
        actor: a.issuer,
        detail: `${mint.failureReason ?? "Failed."}${refundSentence}`,
      });
    } else {
      attestation = step("attestation", ISSUANCE_TITLES.attestation, {});
    }

    /* mint */
    let mintStep: FlowStep;
    const confirmations = config.chain.confirmations;
    if (evConfirmed) {
      mintStep = step("mint", ISSUANCE_TITLES.mint, {
        state: "done",
        startedAt: evSubmitted?.at ?? evAttest?.at ?? null,
        finishedAt: evConfirmed.at,
        actor: a.chain,
        detail: `${sgd} of ${symbol} created in block ${evConfirmed.data.blockNumber.toLocaleString("en-US")} and delivered to ${short(mint.walletAddress)} (${confirmations} confirmation${confirmations === 1 ? "" : "s"}).`,
        refs: [...this.txRef("Mint transaction", evConfirmed.data.txHash), ...this.blockRef(evConfirmed.data.blockNumber)],
      });
    } else if (mint.status === "minting") {
      mintStep = step("mint", ISSUANCE_TITLES.mint, {
        state: "active",
        startedAt: evAttest?.at ?? null,
        actor: a.chain,
        detail: evSubmitted ? `Mint transaction sent; waiting for ${confirmations} confirmation${confirmations === 1 ? "" : "s"}.` : "Sending the mint transaction.",
        refs: this.txRef("Mint transaction", row.mint_tx_hash),
      });
    } else if (mint.status === "failed" && evAttest) {
      mintStep = step("mint", ISSUANCE_TITLES.mint, {
        state: "failed",
        finishedAt: evFailed?.at ?? null,
        actor: a.chain,
        detail: `${mint.failureReason ?? "Failed."}${refundSentence}`,
        refs: this.txRef("Mint transaction", row.mint_tx_hash),
      });
    } else {
      mintStep = step("mint", ISSUANCE_TITLES.mint, {});
    }

    /* delivered */
    let delivered: FlowStep;
    const recon: Reconciliation | undefined = evRecon?.data.recon;
    if (evCompleted) {
      delivered = step("delivered", ISSUANCE_TITLES.delivered, {
        state: "done",
        startedAt: evConfirmed?.at ?? null,
        finishedAt: evCompleted.at,
        actor: a.issuer,
        detail: `Books updated; reconciliation ${recon?.status ?? "run"} (bank ${formatSgd(recon?.bankReserveCents ?? 0)}, supply ${formatSgd(recon?.onchainSupplyCents ?? 0)}). ${this.notifiedSentence(deliveries, "mint.completed")}`,
        refs: [...this.ledgerRef(mintEntry), ...this.webhookRefs(deliveries, ["mint.completed"])],
      });
    } else if (evConfirmed) {
      delivered = step("delivered", ISSUANCE_TITLES.delivered, { state: "active", startedAt: evConfirmed.at, actor: a.issuer, detail: "Updating the books and reconciling." });
    } else {
      delivered = step("delivered", ISSUANCE_TITLES.delivered, {});
    }

    const steps = closeOut([requested, funds, checks, approval, attestation, mintStep, delivered], final);
    return {
      id,
      kind: "issuance",
      ...this.common(customer),
      amountCents: mint.amountCents,
      walletAddress: mint.walletAddress,
      status: mint.status,
      createdAt: mint.createdAt,
      completedAt: mint.completedAt,
      failureReason: mint.failureReason,
      steps,
      messages: this.messages(events, {
        amountCents: mint.amountCents,
        symbol,
        approvals: mint.approvals,
        reference: mint.reference,
        fundsTxnAt: optIso(row.funds_txn_at),
        permitTxHash: null,
        createdVia: row.created_via,
      }),
      depositInstructions: view.depositInstructions,
      request,
      webhooks: deliveries,
      lastSeq: events.length ? events[events.length - 1].seq : 0,
    };
  }

  /* ───────────── Redemption ───────────── */

  private async redemption(id: string): Promise<FlowView> {
    const { config } = this.app;
    const row: RedemptionRow = await this.redemptions.row(id);
    const r: Redemption = await this.redemptions.get(id);
    const customer = await this.customers.get(row.customer_id);
    const [events, request, deliveries] = await Promise.all([this.app.bus.ofFlow(id), this.apiLog.creatorOf(id), this.webhooks.ofFlow(id)]);
    const a = this.actors(customer);
    const sgd = formatSgd(r.amountCents);
    const symbol = config.token.symbol;
    const final = ["completed", "rejected", "failed"].includes(r.status);
    const threshold = formatSgd(config.policy.redemptionApprovalThresholdCents);

    const evTokens = this.find(events, "redeem.tokens.received");
    const evAwaiting = this.find(events, "redeem.awaiting_approval");
    const evBurn = this.find(events, "redeem.burn.confirmed");
    const evPayout = this.find(events, "redeem.payout.sent");
    const evRejected = this.find(events, "redeem.rejected");
    const evFailed = this.find(events, "redeem.failed");
    const evCompleted = this.find(events, "redeem.completed");
    const evRecon = this.findLast(events, "recon.completed");
    const evAttest = this.find(events, "attestation.confirmed");
    const ledger = events.filter((e): e is Ev<"ledger.posted"> => e.type === "ledger.posted").map((e) => e.data.entry);
    const payoutEntry = ledger.find((e) => e.lines.some((l) => l.accountCode === ACCOUNT.RESERVE_CASH && l.creditCents > 0));
    const lastApprovalAt = r.approvals.at(-1)?.at ?? null;

    const requested = step("requested", REDEMPTION_TITLES.requested, {
      state: "done",
      startedAt: r.createdAt,
      finishedAt: r.createdAt,
      actor: row.created_via === "api" ? a.partner : a.wallet(r.walletAddress),
      detail: `${customer.legalName} asked to redeem ${sgd} from ${short(r.walletAddress)} with a permit signed by that wallet.`,
      refs: this.apiRef(request),
    });

    const checkList = (typeof row.checks === "string" ? JSON.parse(row.checks) : row.checks) as CheckResult[];
    const checks = step("checks", REDEMPTION_TITLES.checks, {
      state: "done",
      startedAt: r.createdAt,
      finishedAt: r.createdAt,
      actor: a.issuer,
      checks: checkList,
      detail:
        row.created_via === "api"
          ? `All ${checkList.length} checks passed before the request was accepted, including the permit signature.`
          : `${checkList.length} checks passed; the contract checks the permit itself when it is submitted.`,
    });

    let collect: FlowStep;
    if (evTokens) {
      collect = step("collect", REDEMPTION_TITLES.collect, {
        state: "done",
        startedAt: r.createdAt,
        finishedAt: evTokens.at,
        actor: a.chain,
        detail: `permit() and transferFrom() mined: ${sgd} moved from ${short(r.walletAddress)} to the issuer's minter address, where it is held (block ${evTokens.data.blockNumber.toLocaleString("en-US")}).`,
        refs: [...this.txRef("Permit transaction", row.permit_tx_hash), ...this.txRef("Collect transaction", evTokens.data.txHash), ...this.blockRef(evTokens.data.blockNumber)],
      });
    } else if (r.status === "requested") {
      collect = step("collect", REDEMPTION_TITLES.collect, {
        state: "active",
        startedAt: r.createdAt,
        actor: a.chain,
        detail: "Submitting the permit and collecting the coins.",
        refs: [...this.txRef("Permit transaction", row.permit_tx_hash), ...this.txRef("Collect transaction", row.collect_tx_hash)],
      });
    } else {
      collect = step("collect", REDEMPTION_TITLES.collect, {
        state: "failed",
        startedAt: r.createdAt,
        finishedAt: evFailed?.at ?? r.completedAt,
        actor: a.chain,
        detail: `The contract refused: ${r.failureReason ?? "unknown reason"}. Nothing moved.`,
      });
    }

    let approval: FlowStep;
    const labels = r.approvals.map((x) => x.approverLabel);
    if (r.requiredApprovals === 0) {
      approval = step("approval", REDEMPTION_TITLES.approval, {
        state: "skipped",
        detail: `${sgd} is at or below ${threshold}: no approval needed, no person involved.`,
      });
    } else if (r.approvals.length >= r.requiredApprovals) {
      approval = step("approval", REDEMPTION_TITLES.approval, {
        state: "done",
        startedAt: evAwaiting?.at ?? null,
        finishedAt: lastApprovalAt,
        actor: a.officers(labels),
        detail: `Approved by ${labels.join(" and ")}.`,
      });
    } else if (r.status === "rejected" || row.pending_return) {
      const reason = r.failureReason ?? (row.pending_return as { reason?: string } | null)?.reason ?? "Rejected.";
      const by = /^Rejected by (.+?): /.exec(reason)?.[1];
      approval = step("approval", REDEMPTION_TITLES.approval, {
        state: "failed",
        startedAt: evAwaiting?.at ?? null,
        finishedAt: evRejected?.at ?? null,
        actor: by ? a.officers([by]) : null,
        detail: evRejected
          ? `${sentence(reason)} The coins were sent back to ${short(r.walletAddress)} in block ${toInt(row.return_block_number).toLocaleString("en-US")}.`
          : `${sentence(reason)} Sending the coins back to ${short(r.walletAddress)}.`,
        refs: [...this.txRef("Return transaction", evRejected?.data.returnTxHash ?? row.return_tx_hash), ...this.blockRef(row.return_block_number === null ? null : toInt(row.return_block_number))],
      });
    } else if (r.status === "awaiting_approval") {
      approval = step("approval", REDEMPTION_TITLES.approval, {
        state: "waiting",
        startedAt: evAwaiting?.at ?? null,
        detail: "The coins are held by the issuer until the officer approves (burn and pay) or rejects (send them back).",
        waitingFor: `The treasury officer: redemptions above ${threshold} need one approval.`,
      });
    } else {
      approval = step("approval", REDEMPTION_TITLES.approval, {});
    }

    let burn: FlowStep;
    if (evBurn) {
      burn = step("burn", REDEMPTION_TITLES.burn, {
        state: "done",
        startedAt: lastApprovalAt ?? evTokens?.at ?? null,
        finishedAt: evBurn.at,
        actor: a.chain,
        detail: `${sgd} of ${symbol} destroyed in block ${evBurn.data.blockNumber.toLocaleString("en-US")}; supply is now ${formatSgd(evBurn.data.totalSupplyCents)}.`,
        refs: [...this.txRef("Burn transaction", evBurn.data.txHash), ...this.blockRef(evBurn.data.blockNumber)],
      });
    } else if (r.status === "approved" || (r.status === "tokens_received" && r.requiredApprovals === 0)) {
      burn = step("burn", REDEMPTION_TITLES.burn, {
        state: "active",
        startedAt: lastApprovalAt ?? evTokens?.at ?? null,
        actor: a.chain,
        detail: "Burning the held coins.",
        refs: this.txRef("Burn transaction", row.burn_tx_hash),
      });
    } else {
      burn = step("burn", REDEMPTION_TITLES.burn, {});
    }

    let payout: FlowStep;
    if (evPayout) {
      payout = step("payout", REDEMPTION_TITLES.payout, {
        state: "done",
        startedAt: evBurn?.at ?? null,
        finishedAt: evPayout.at,
        actor: a.bank,
        detail: `${sgd} paid from the trust account to ${customer.legalName}'s bank account ${evPayout.data.toAccountId} (bank transaction ${evPayout.data.bankTxnId}).`,
        refs: [...this.bankRef("Bank transaction", evPayout.data.bankTxnId), ...this.ledgerRef(payoutEntry)],
      });
    } else if (r.status === "burned") {
      payout = step("payout", REDEMPTION_TITLES.payout, { state: "active", startedAt: evBurn?.at ?? null, actor: a.bank, detail: "Paying out through the bank API." });
    } else {
      payout = step("payout", REDEMPTION_TITLES.payout, {});
    }

    let settled: FlowStep;
    const recon = evRecon?.data.recon;
    if (evCompleted) {
      settled = step("settled", REDEMPTION_TITLES.settled, {
        state: "done",
        startedAt: evPayout?.at ?? null,
        finishedAt: evCompleted.at,
        actor: a.issuer,
        detail: `New proof of cash posted (${formatSgd(evAttest?.data.attestedReservesCents ?? 0)}); reconciliation ${recon?.status ?? "run"}. ${this.notifiedSentence(deliveries, "redemption.completed")}`,
        refs: [...this.txRef("Attestation transaction", evAttest?.data.txHash), ...this.webhookRefs(deliveries, ["redemption.completed"])],
      });
    } else if (r.status === "paid_out") {
      settled = step("settled", REDEMPTION_TITLES.settled, {
        state: "active",
        startedAt: evPayout?.at ?? null,
        actor: a.issuer,
        detail: "Posting the lower reserve figure on-chain and reconciling.",
        refs: this.txRef("Attestation transaction", row.attestation_tx_hash),
      });
    } else {
      settled = step("settled", REDEMPTION_TITLES.settled, {});
    }

    const steps = closeOut([requested, checks, collect, approval, burn, payout, settled], final);
    // A rejection ends the flow at the approval step: what follows did not happen.
    if (r.status === "rejected") for (const s of steps.slice(4)) s.state = "skipped" as StepState;
    return {
      id,
      kind: "redemption",
      ...this.common(customer),
      amountCents: r.amountCents,
      walletAddress: r.walletAddress,
      status: r.status,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      failureReason: r.failureReason,
      steps,
      messages: this.messages(events, {
        amountCents: r.amountCents,
        symbol,
        approvals: r.approvals,
        reference: null,
        fundsTxnAt: null,
        permitTxHash: row.permit_tx_hash,
        createdVia: row.created_via,
      }),
      depositInstructions: null,
      request,
      webhooks: deliveries,
      lastSeq: events.length ? events[events.length - 1].seq : 0,
    };
  }
}

/** Ends a free-text reason with a full stop so another sentence can follow it. */
function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}
