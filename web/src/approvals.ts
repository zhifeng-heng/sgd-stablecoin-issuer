import type { ApprovalRecord, CheckResult, Hex, MintRequest, PolicyInfo, Redemption } from "../../shared/types";
import type { StaffUser } from "../../shared/api-v1";
import { clock, plural, sgd } from "./format";

/** One item in an approval queue, mint or redemption, in the same shape. */
export interface ApprovalItem {
  kind: "mint" | "redemption";
  id: string;
  customerId: string;
  amountCents: number;
  walletAddress: Hex;
  approvals: ApprovalRecord[];
  requiredApprovals: number;
  checks: CheckResult[] | null; // mints carry their checks; a redemption's live in its FlowView
  trackingUrl: string;
  createdAt: string;
}

export const fromMint = (m: MintRequest): ApprovalItem => ({
  kind: "mint",
  id: m.id,
  customerId: m.customerId,
  amountCents: m.amountCents,
  walletAddress: m.walletAddress,
  approvals: m.approvals,
  requiredApprovals: m.requiredApprovals,
  checks: m.checks,
  trackingUrl: m.trackingUrl,
  createdAt: m.createdAt,
});

export const fromRedemption = (r: Redemption): ApprovalItem => ({
  kind: "redemption",
  id: r.id,
  customerId: r.customerId,
  amountCents: r.amountCents,
  walletAddress: r.walletAddress,
  approvals: r.approvals,
  requiredApprovals: r.requiredApprovals,
  checks: null,
  trackingUrl: r.trackingUrl,
  createdAt: r.createdAt,
});

export const isPolicy = (a: ApprovalRecord) => a.approverId === "policy";

/** Approver ids that may approve this kind of item. */
export function eligibleApprovers(item: ApprovalItem, policy: PolicyInfo): string[] {
  return item.kind === "redemption" ? [policy.redemptionApproverId] : policy.approvers.map((a) => a.id);
}

export const approverLabel = (id: string, policy: PolicyInfo) =>
  policy.approvers.find((a) => a.id === id)?.label ?? id;

/** True when an approval record belongs to this staff user. */
export function isMine(a: ApprovalRecord, user: StaffUser): boolean {
  if (a.approverId === user.id || a.approverId === user.username) return true;
  return Boolean(user.displayName) && a.approverLabel.includes(user.displayName);
}

export interface Verdict {
  canApprove: boolean;
  /** Any officer with an eligible role may reject, even after approving. */
  canReject: boolean;
  /** One plain sentence: what this user can do, or who is still needed. */
  note: string;
  tone: "ok" | "wait" | "info";
}

/** What the signed-in officer can do with this item, said plainly. */
export function verdictFor(item: ApprovalItem, user: StaffUser, policy: PolicyInfo): Verdict {
  const remaining = Math.max(item.requiredApprovals - item.approvals.length, 0);
  const eligible = eligibleApprovers(item, policy);
  const held = user.roles.filter((r) => eligible.includes(r));
  const canReject = held.length > 0 && remaining > 0;
  if (remaining === 0) return { canApprove: false, canReject, note: "Fully approved. The issuer is carrying on.", tone: "ok" };

  const mine = item.approvals.find((a) => isMine(a, user));
  if (mine) {
    return {
      canApprove: false,
      canReject,
      note: `You approved at ${clock(mine.at)}. ${remaining} more ${plural(remaining, "approval")} must come from a different officer.`,
      tone: "wait",
    };
  }

  if (held.length === 0) {
    const needed = eligible.map((id) => approverLabel(id, policy)).join(" or ");
    return { canApprove: false, canReject, note: `This needs the ${needed}. Your login cannot approve it.`, tone: "info" };
  }

  const taken = new Set(item.approvals.map((a) => a.approverId));
  const open = held.filter((r) => !taken.has(r));
  if (open.length === 0) {
    const missing = eligible.filter((id) => !taken.has(id)).map((id) => approverLabel(id, policy));
    return {
      canApprove: false,
      canReject,
      note: missing.length
        ? `The ${held.map((r) => approverLabel(r, policy)).join(" and ")} approval is in. It now needs the ${missing.join(" or ")}.`
        : "Your role has already approved. A different officer is needed.",
      tone: "wait",
    };
  }

  const position = item.approvals.length + 1;
  return {
    canApprove: true,
    canReject,
    note:
      item.requiredApprovals > 1
        ? `Your approval would be ${position} of ${item.requiredApprovals}.${position < item.requiredApprovals ? " A different officer gives the other." : ""}`
        : "One approval is needed. Yours completes it.",
    tone: "info",
  };
}

/** Why this item needs approval at all, from the written policy. */
export function policyReason(item: ApprovalItem, policy: PolicyInfo): string {
  if (item.kind === "redemption") {
    return `Redemptions above ${sgd(policy.redemptionApprovalThresholdCents)} need the ${approverLabel(policy.redemptionApproverId, policy)} before any coin is destroyed.`;
  }
  if (item.requiredApprovals > 1) return `Above ${sgd(policy.dualApprovalThresholdCents)} two different officers must approve.`;
  return policy.autoApproveMaxCents > 0
    ? `Above ${sgd(policy.autoApproveMaxCents)} an officer must approve. Smaller amounts pass by written policy.`
    : `Up to ${sgd(policy.dualApprovalThresholdCents)} one officer approves. Above it, two.`;
}
