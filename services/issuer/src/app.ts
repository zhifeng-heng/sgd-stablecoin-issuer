import type { BankClient } from "./bankClient.ts";
import type { Chain } from "./chain.ts";
import type { IssuerConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { EventBus } from "./events.ts";
import type { Ledger } from "./ledger.ts";
import type { Sanctions } from "./sanctions.ts";
import type { Tracking } from "./tracking.ts";
import type { Mutex } from "./util.ts";

/** Everything the flows need, wired once at startup. */
export interface App {
  config: IssuerConfig;
  db: Db;
  bus: EventBus;
  chain: Chain;
  bank: BankClient;
  sanctions: Sanctions;
  ledger: Ledger;
  tracking: Tracking;
  /**
   * Held while a real-world step and its ledger posting are in between (transaction sent but
   * not yet booked, payout made but not yet booked), and while reconciling. Reconciliation
   * therefore never sees a half-booked step of our own.
   */
  books: Mutex;
  /** The issuer's trust account at the bank. */
  trustAccountId: string;
  log: (message: string) => void;
  warn: (message: string) => void;
}

/** Who approved or rejected: a staff login, a presenter token (local demo only), or the policy rule. */
export interface ApproverIdentity {
  /** Unique per person: "staff_alicia", "presenter:treasury", "policy". The same actor never counts twice. */
  actorId: string;
  /** The approver ids (officer roles) this identity may act as, e.g. ["treasury"]. */
  approverIds: string[];
  /** Shown after the role label: "Treasury officer (Alicia Tan)". Null for presenter tokens. */
  displayName: string | null;
}
