import type { AppState, ApprovalRecord, DemoEvent, LedgerEntry } from "../../shared/types";
import { amount, clock, plural, sgd, short } from "./format";

export type Tone = "cash" | "coin" | "ok" | "wait" | "warn" | "info";
export type IconName =
  | "bank"
  | "vault"
  | "shield"
  | "keys"
  | "cube"
  | "wallet"
  | "book"
  | "snow"
  | "pause"
  | "stop"
  | "user"
  | "scale"
  | "code"
  | "bell"
  | "flame"
  | "clock";

export interface Line {
  icon: IconName;
  tone: Tone;
  /** One sentence a non-specialist can follow. */
  plain: string;
  /** What actually ran: hashes, block numbers, ledger lines. */
  tech: string[];
  txHash?: string;
}

const ledgerLines = (entry: LedgerEntry) =>
  entry.lines.map((l) =>
    l.debitCents > 0
      ? `Dr ${l.accountName} ${sgd(l.debitCents)}`
      : `Cr ${l.accountName} ${sgd(l.creditCents)}`,
  );

/** Turns one real backend event into a sentence. No event, no sentence. */
/**
 * One event in plain words. Names like "Tidewell Payments Pte. Ltd." end in a full stop of their own,
 * so a sentence ending on one would show two; they collapse to one here, once for every sentence.
 */
export function describe(event: DemoEvent, state: AppState): Line {
  const line = describeEvent(event, state);
  return { ...line, plain: oneStop(line.plain) };
}

/** "Ltd.." → "Ltd.", leaving "…" and "..." alone. */
export const oneStop = (text: string) => text.replace(/(?<!\.)\.\.(?!\.)/g, ".");

function describeEvent(event: DemoEvent, state: AppState): Line {
  const sym = state.config.token.symbol;
  const nameOf = (customerId: string | null | undefined) =>
    state.customers.find((c) => c.id === customerId)?.legalName ?? "the customer";
  const mintCustomer = (mintRequestId: string) =>
    nameOf(state.mintRequests.find((m) => m.id === mintRequestId)?.customerId);
  const redeemCustomer = (redemptionId: string) =>
    nameOf(state.redemptions.find((r) => r.id === redemptionId)?.customerId);
  const partnerName = (partnerId: string) => nameOf(partnerId);
  /** The recorded label when we have it ("Compliance officer (Alicia Tan)"), else the approver's role label. */
  const approverLabel = (id: string, records: ApprovalRecord[] = []) =>
    id === "policy"
      ? (records.find((a) => a.approverId === "policy")?.approverLabel ?? "The written policy")
      : (records.find((a) => a.approverId === id)?.approverLabel ??
        state.config.policy.approvers.find((a) => a.id === id)?.label ??
        id);

  switch (event.type) {
    case "chain.block":
      return { icon: "cube", tone: "info", plain: `Block ${event.data.number} sealed.`, tech: [event.data.hash] };

    case "customer.created":
      return {
        icon: "user",
        tone: "info",
        plain: `${event.data.customer.legalName} applied to become a customer.`,
        tech: [`Wallet ${event.data.customer.walletAddress}`, `Country ${event.data.customer.country}`],
      };

    case "screening.completed": {
      const r = event.data.result;
      const scope = `${r.listEntryCount.toLocaleString("en-SG")} names and ${r.cryptoAddressCount.toLocaleString("en-SG")} crypto addresses on the ${r.list} list`;
      if (r.outcome === "clear") {
        return {
          icon: "shield",
          tone: "ok",
          plain: `Sanctions check passed. ${r.nameChecked} and their wallet were compared with ${scope}.`,
          tech: [`Wallet checked ${r.walletChecked}`, "No name or address match"],
        };
      }
      const why = r.walletHit
        ? `their wallet is listed${r.walletListedName ? ` under ${r.walletListedName}` : ""}`
        : `their name matches ${r.nameHits[0]?.listedName ?? "a listed party"}`;
      return {
        icon: "shield",
        tone: "warn",
        plain: `Sanctions check failed: ${why}.`,
        tech: [
          `Compared with ${scope}`,
          ...r.nameHits.slice(0, 3).map((h) => `${h.listedName} (${h.program}) score ${h.score.toFixed(2)}`),
        ],
      };
    }

    case "customer.activated":
      return {
        icon: "user",
        tone: "ok",
        plain: `${event.data.customer.legalName} is approved and has a personal deposit number.`,
        tech: [`Virtual account ${event.data.customer.virtualAccountNumber ?? ""}`],
      };

    case "customer.blocked":
      return {
        icon: "stop",
        tone: "warn",
        plain: `${event.data.customer.legalName} was blocked. No account was opened and no coins can be issued to them.`,
        tech: [`Wallet ${event.data.customer.walletAddress}`],
      };

    case "bank.deposit.received":
      return {
        icon: "vault",
        tone: "cash",
        plain: `${sgd(event.data.amountCents)} from ${nameOf(event.data.customerId)} arrived in the trust account. The bank's signed notice was verified.`,
        tech: [
          `Bank transaction ${event.data.bankTxnId}`,
          `Virtual account ${event.data.virtualAccountNumber}`,
          `Trust balance now ${sgd(event.data.trustBalanceCents)}`,
        ],
      };

    case "ledger.posted":
      return {
        icon: "book",
        tone: "info",
        plain: `Books updated: ${event.data.entry.description}.`,
        tech: ledgerLines(event.data.entry),
      };

    case "mint.checks.completed": {
      const failed = event.data.checks.filter((c) => !c.ok);
      return {
        icon: "shield",
        tone: event.data.passed ? "ok" : "warn",
        plain: event.data.passed
          ? `All ${event.data.checks.length} pre-issue checks passed.`
          : `Pre-issue check failed: ${failed.map((c) => c.name).join(", ")}.`,
        tech: event.data.checks.map((c) => `${c.ok ? "pass" : "FAIL"}  ${c.name}: ${c.detail}`),
      };
    }

    case "mint.awaiting_approval": {
      const m = event.data.mintRequest;
      return {
        icon: "keys",
        tone: "wait",
        plain: `No coin exists yet. ${m.requiredApprovals} ${plural(m.requiredApprovals, "officer")} must approve ${sgd(m.amountCents)} first.`,
        tech: [`Mint request ${m.id}`, `Policy: ${m.requiredApprovals} of ${state.config.policy.approvers.length} approvers`],
      };
    }

    case "mint.approval.recorded": {
      const records = state.mintRequests.find((m) => m.id === event.data.mintRequestId)?.approvals ?? [];
      const byPolicy = event.data.approverId === "policy";
      return {
        icon: byPolicy ? "book" : "keys",
        tone: "ok",
        plain: byPolicy
          ? `Approved by written policy: ${approverLabel("policy", records).replace(/^Policy:\s*/i, "")}. No officer was needed.`
          : `${approverLabel(event.data.approverId, records)} approved (${event.data.approvals} of ${event.data.required}).`,
        tech: [`Mint request ${event.data.mintRequestId}`, `Approver id ${event.data.approverId}`],
      };
    }

    case "attestation.confirmed":
      return {
        icon: "scale",
        tone: "ok",
        plain: `Proof of cash recorded on the blockchain: ${sgd(event.data.attestedReservesCents)} held at the bank.`,
        tech: [`Block ${event.data.blockNumber}`, `Bank balance read ${sgd(event.data.bankBalanceCents)}`],
        txHash: event.data.txHash,
      };

    case "mint.tx.submitted":
      return {
        icon: "cube",
        tone: "coin",
        plain: `Order to create ${amount(event.data.amountCents)} ${sym} sent to the blockchain. Waiting for the next block.`,
        tech: [`Minter key ${short(event.data.minter)}`, `To ${event.data.to}`],
        txHash: event.data.txHash,
      };

    case "mint.tx.confirmed":
      return {
        icon: "cube",
        tone: "coin",
        plain: `Coins created in block ${event.data.blockNumber}. ${amount(event.data.totalSupplyCents)} ${sym} now exist in total.`,
        tech: [
          `Gas used ${event.data.gasUsed}`,
          `Minter's remaining limit ${sgd(event.data.minterAllowanceCents)}`,
        ],
        txHash: event.data.txHash,
      };

    case "mint.completed": {
      const m = event.data.mintRequest;
      return {
        icon: "wallet",
        tone: "coin",
        plain: `Done. ${nameOf(m.customerId)} holds ${amount(m.amountCents)} ${sym}, backed one for one by cash in trust.`,
        tech: [`Mint request ${m.id}`],
        txHash: m.mintTxHash ?? undefined,
      };
    }

    case "mint.rejected": {
      const m = event.data.mintRequest;
      return {
        icon: "stop",
        tone: "warn",
        plain: `Request rejected. ${sgd(m.amountCents)} was sent back to ${nameOf(m.customerId)}'s bank.`,
        tech: [
          m.failureReason ? `Reason: ${m.failureReason}` : "No reason given",
          event.data.refundBankTxnId ? `Refund transaction ${event.data.refundBankTxnId}` : "No refund transaction",
        ],
      };
    }

    case "mint.created": {
      const m = event.data.mintRequest;
      return {
        icon: "code",
        tone: "info",
        plain: `${nameOf(m.customerId)} asked for ${amount(m.requestedAmountCents ?? m.amountCents)} ${sym} through the API. Nothing happens until the money arrives${m.reference ? ` with reference ${m.reference}` : ""}.`,
        tech: [`Mint request ${m.id}`, m.expiresAt ? `Expires ${clock(m.expiresAt)}` : "No expiry"],
      };
    }

    case "mint.expired": {
      const m = event.data.mintRequest;
      return {
        icon: "clock",
        tone: "warn",
        plain: `${nameOf(m.customerId)}'s request for ${sgd(m.requestedAmountCents ?? m.amountCents)} expired with no money received. Nothing was created.`,
        tech: [`Mint request ${m.id}`],
      };
    }

    case "mint.failed":
      return {
        icon: "stop",
        tone: "warn",
        plain: `Issuance for ${mintCustomer(event.data.mintRequestId)} stopped: ${event.data.reason}`,
        tech: [`Mint request ${event.data.mintRequestId}`],
      };

    case "redeem.requested": {
      const r = event.data.redemption;
      return {
        icon: "wallet",
        tone: "coin",
        plain: `${nameOf(r.customerId)} asked to swap ${amount(r.amountCents)} ${sym} back into cash and signed the request in their own wallet.`,
        tech: [`Redemption ${r.id}`, "EIP-2612 permit signature verified on-chain"],
      };
    }

    case "redeem.awaiting_approval": {
      const r = event.data.redemption;
      return {
        icon: "keys",
        tone: "wait",
        plain: `${amount(r.amountCents)} ${sym} is held by the issuer. Above ${sgd(state.config.policy.redemptionApprovalThresholdCents)} the ${approverLabel(state.config.policy.redemptionApproverId)} must approve before the coins are destroyed.`,
        tech: [`Redemption ${r.id}`, `Required approvals ${r.requiredApprovals}`],
      };
    }

    case "redeem.approval.recorded": {
      const records = state.redemptions.find((r) => r.id === event.data.redemptionId)?.approvals ?? [];
      return {
        icon: "keys",
        tone: "ok",
        plain: `${approverLabel(event.data.approverId, records)} approved the redemption (${event.data.approvals} of ${event.data.required}).`,
        tech: [`Redemption ${event.data.redemptionId}`, `Approver id ${event.data.approverId}`],
      };
    }

    case "redeem.rejected": {
      const r = event.data.redemption;
      return {
        icon: "stop",
        tone: "warn",
        plain: `Redemption rejected. ${amount(r.amountCents)} ${sym} went back to ${nameOf(r.customerId)}'s wallet. No cash moved.`,
        tech: [r.failureReason ? `Reason: ${r.failureReason}` : "No reason given", `Redemption ${r.id}`],
        txHash: event.data.returnTxHash ?? undefined,
      };
    }

    case "redeem.tokens.received":
      return {
        icon: "cube",
        tone: "coin",
        plain: `${amount(event.data.amountCents)} ${sym} collected from ${redeemCustomer(event.data.redemptionId)}'s wallet.`,
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "redeem.burn.confirmed":
      return {
        icon: "cube",
        tone: "coin",
        plain: `Coins destroyed in block ${event.data.blockNumber}. ${amount(event.data.totalSupplyCents)} ${sym} remain in total.`,
        tech: [`Redemption ${event.data.redemptionId}`],
        txHash: event.data.txHash,
      };

    case "redeem.payout.sent":
      return {
        icon: "bank",
        tone: "cash",
        plain: `${sgd(event.data.amountCents)} paid from the trust account to ${redeemCustomer(event.data.redemptionId)}'s bank.`,
        tech: [
          `Bank transaction ${event.data.bankTxnId}`,
          `Trust balance now ${sgd(event.data.trustBalanceCents)}`,
        ],
      };

    case "redeem.completed":
      return {
        icon: "bank",
        tone: "ok",
        plain: `Redemption complete for ${nameOf(event.data.redemption.customerId)}.`,
        tech: [`Redemption ${event.data.redemption.id}`],
      };

    case "redeem.failed":
      return {
        icon: "stop",
        tone: "warn",
        plain: `Redemption for ${redeemCustomer(event.data.redemptionId)} stopped: ${event.data.reason}`,
        tech: [`Redemption ${event.data.redemptionId}`],
      };

    case "partner.created":
      return {
        icon: "user",
        tone: "info",
        plain: `${event.data.name} was set up as an API partner.`,
        tech: [`Partner ${event.data.partnerId}`],
      };

    case "wallet.activated":
      return {
        icon: "shield",
        tone: "ok",
        plain: `${partnerName(event.data.partnerId)} registered wallet ${short(event.data.wallet.address)}. It passed sanctions screening.`,
        tech: [`Wallet ${event.data.wallet.address}`, event.data.wallet.label ? `Label ${event.data.wallet.label}` : "No label"],
      };

    case "wallet.blocked":
      return {
        icon: "stop",
        tone: "warn",
        plain: `Wallet ${short(event.data.wallet.address)} from ${partnerName(event.data.partnerId)} was blocked by sanctions screening.`,
        tech: [`Wallet ${event.data.wallet.address}`],
      };

    case "api.request": {
      const q = event.data.request;
      return {
        icon: "code",
        tone: q.statusCode < 400 ? "info" : "warn",
        plain: `${partnerName(q.partnerId)} called ${q.method} ${q.path}: ${q.statusCode < 400 ? "accepted" : `refused (${q.errorCode ?? q.statusCode})`}.`,
        tech: [`HTTP ${q.statusCode} in ${q.durationMs} ms`, ...(q.idempotencyKey ? [`Idempotency-Key ${q.idempotencyKey}`] : [])],
      };
    }

    case "webhook.delivered": {
      const w = event.data.delivery;
      return {
        icon: "bell",
        tone: "ok",
        plain: `Partner notified: ${w.eventType} delivered to ${w.endpointHost}.`,
        tech: [`HTTP ${w.lastStatusCode ?? "?"}`, `Attempt ${w.attempts}`],
      };
    }

    case "webhook.failed": {
      const w = event.data.delivery;
      return {
        icon: "bell",
        tone: "warn",
        plain: `Could not notify ${w.endpointHost} of ${w.eventType}${w.nextAttemptAt ? `. Retrying at ${clock(w.nextAttemptAt)}` : ""}.`,
        tech: [w.lastError ?? `HTTP ${w.lastStatusCode ?? "no response"}`, `Attempt ${w.attempts}`],
      };
    }

    case "control.frozen":
      return {
        icon: "snow",
        tone: "warn",
        plain: `Wallet ${short(event.data.address)} frozen by the compliance key. It can neither send nor receive.`,
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "control.unfrozen":
      return {
        icon: "snow",
        tone: "ok",
        plain: `Wallet ${short(event.data.address)} released by the compliance key.`,
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "control.paused":
      return {
        icon: "pause",
        tone: "warn",
        plain: "Every transfer, mint and burn is paused by the pauser key.",
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "control.unpaused":
      return {
        icon: "pause",
        tone: "ok",
        plain: "The coin is running again.",
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "control.allowance.set":
      return {
        icon: "keys",
        tone: "info",
        plain: `Minting limit set to ${sgd(event.data.minterAllowanceCents)} by the master key.`,
        tech: [`Block ${event.data.blockNumber}`],
        txHash: event.data.txHash,
      };

    case "guard.unbacked_mint.rejected":
      return {
        icon: "stop",
        tone: "warn",
        plain: `An attempt to create ${amount(event.data.attemptedCents)} ${sym} with no cash behind it was refused by the contract itself.`,
        tech: [
          `Revert reason: ${event.data.revertReason}`,
          `Proven cash ${sgd(event.data.attestedReservesCents)}, coins in existence ${amount(event.data.totalSupplyCents)}`,
          event.data.blockNumber ? `Failed transaction recorded in block ${event.data.blockNumber}` : "Rejected at simulation",
        ],
        txHash: event.data.txHash ?? undefined,
      };

    case "recon.completed": {
      const r = event.data.recon;
      return {
        icon: "scale",
        tone: r.status === "balanced" ? "ok" : "warn",
        plain:
          r.status === "balanced"
            ? "Three-way check passed: the bank, the books and the blockchain agree."
            : `Three-way check found a mismatch: ${r.note}`,
        tech: [
          `Bank ${sgd(r.bankReserveCents)}`,
          `Books ${sgd(r.ledgerLiabilityCents)}`,
          `Chain ${amount(r.onchainSupplyCents)} at block ${r.blockNumber}`,
        ],
      };
    }
  }
}

/** Short label for a transaction of ours when it shows up inside a block. */
export function txLabels(events: DemoEvent[]): Map<string, { label: string; tone: Tone }> {
  const labels = new Map<string, { label: string; tone: Tone }>();
  const put = (hash: string | null | undefined, label: string, tone: Tone) => {
    if (hash) labels.set(hash.toLowerCase(), { label, tone });
  };
  for (const e of events) {
    switch (e.type) {
      case "attestation.confirmed":
        put(e.data.txHash, "Proof of cash", "ok");
        break;
      case "mint.tx.confirmed":
        put(e.data.txHash, "Mint", "coin");
        break;
      case "redeem.tokens.received":
        put(e.data.txHash, "Collect", "coin");
        break;
      case "redeem.burn.confirmed":
        put(e.data.txHash, "Burn", "coin");
        break;
      case "redeem.rejected":
        put(e.data.returnTxHash, "Return", "warn");
        break;
      case "mint.tx.submitted":
        if (!labels.has(e.data.txHash.toLowerCase())) put(e.data.txHash, "Mint", "coin");
        break;
      case "control.frozen":
        put(e.data.txHash, "Freeze", "warn");
        break;
      case "control.unfrozen":
        put(e.data.txHash, "Unfreeze", "ok");
        break;
      case "control.paused":
        put(e.data.txHash, "Pause", "warn");
        break;
      case "control.unpaused":
        put(e.data.txHash, "Unpause", "ok");
        break;
      case "control.allowance.set":
        put(e.data.txHash, "Limit", "info");
        break;
      case "guard.unbacked_mint.rejected":
        put(e.data.txHash, "Refused mint", "warn");
        break;
    }
  }
  return labels;
}
