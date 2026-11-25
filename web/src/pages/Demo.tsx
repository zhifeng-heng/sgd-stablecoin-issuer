import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { Customer, EventMap, MintRequest, Redemption } from "../../../shared/types";
import { APPROVER_TOKENS, PRESENTER_MODE, bank, type Auth } from "../api";
import { fromMint, fromRedemption, isPolicy, policyReason, verdictFor, type ApprovalItem } from "../approvals";
import { amount, plural, sgd, sgdShort, short } from "../format";
import { Link } from "../router";
import { readPref, setStoryKey, useStaff, useStoryKey, writePref } from "../session";
import { useDemo, type Demo } from "../useDemo";
import { createWallet, signRedemptionPermit } from "../wallet";
import { Books } from "../components/Books";
import { ChainBadge } from "../components/ChainBadge";
import { SanctionsListLink } from "../components/SanctionsList";
import { TxLink } from "../components/TxLink";
import { explorerName } from "../explorer";
import { Icon, type GlyphName } from "../components/Glyphs";
import { Nav, Waiting } from "../components/Nav";
import { Balance, Blocks, Feed } from "../components/Panels";
import { Stage } from "../components/Stage";
import { Alert, useAction, type Action } from "../components/ui";

/** Test money the sandbox bank gives the story's customer, so they have something to send. */
const STARTING_CASH_CENTS = 1_000_000_00;
const STORY_PREF = "story.customer";
// Made-up companies, named the way Singapore registers them. Not places, so they cannot be mistaken for a real firm there.
const NAMES = ["Corvane Logistics Pte. Ltd.", "Brightmoor Exports Pte. Ltd.", "Halvern Commodities Pte. Ltd.", "Norhaven Trading Pte. Ltd.", "Quillstone Foods Pte. Ltd."];

/**
 * Where the story is. Every chapter except the last three is read from the issuer's real state, so
 * a reload, or a second screen, lands on the same chapter: the story cannot drift from the system.
 */
type Chapter = "onboard" | "deposit" | "approve" | "minting" | "minted" | "redeeming" | "redeemed" | "break" | "finale";

const RAIL: { label: string; icon: GlyphName }[] = [
  { label: "Onboard", icon: "shield" },
  { label: "Pay in", icon: "bank" },
  { label: "Approve", icon: "keys" },
  { label: "Mint", icon: "cube" },
  { label: "Cash out", icon: "wallet" },
  { label: "Try to cheat", icon: "stop" },
];
const RAIL_AT: Record<Chapter, number> = { onboard: 0, deposit: 1, approve: 2, minting: 3, minted: 4, redeeming: 4, redeemed: 5, break: 5, finale: 6 };

const newest = <T extends { createdAt: string }>(list: T[]): T | null => [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null;
const MINT_OVER = new Set(["rejected", "failed", "expired"]);
const REDEMPTION_OVER = new Set(["completed", "rejected", "failed"]);

/* ───────────────────────────────────────────────────────────── the card's parts */

/** One chapter: what is happening, why it matters, the one thing to press, and what came of it. */
function Card({ step, title, lead, children }: { step: string; title: ReactNode; lead: ReactNode; children?: ReactNode }) {
  return (
    <motion.section
      className="story-card"
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      transition={{ duration: 0.28, ease: "easeOut" }}
    >
      <div className="story-say">
        <p className="story-step">{step}</p>
        <h2>{title}</h2>
        <p className="story-lead">{lead}</p>
      </div>
      <div className="story-do">{children}</div>
    </motion.section>
  );
}

/** What the last press actually did, in plain words. */
function Outcome({ tone = "good", children }: { tone?: "good" | "stop"; children: ReactNode }) {
  return (
    <p className={`story-outcome ${tone}`}>
      <Icon name={tone === "good" ? "check" : "stop"} size={16} />
      <span>{children}</span>
    </p>
  );
}

/** Amounts to choose between, each saying what it will ask of a person before it is pressed. */
function Choices({ options, value, onChange, disabled }: { options: { cents: number; note: string }[]; value: number; onChange: (cents: number) => void; disabled: boolean }) {
  return (
    <div className="story-choices" role="group" aria-label="Amount">
      {options.map((o) => (
        <button key={o.cents} type="button" className="story-choice" aria-pressed={value === o.cents} onClick={() => onChange(o.cents)} disabled={disabled}>
          <b>{sgdShort(o.cents)}</b>
          <small>{o.note}</small>
        </button>
      ))}
    </div>
  );
}

/**
 * The officers' say, inside the story. One person plays each officer by pressing that officer's
 * button: as the local presenter, or as this browser's guided-demo story, which may approve its own
 * partner's payments only (recorded as "<officer> (guided demo)"). With a staff login the signed-in
 * officer acts as themselves.
 */
function Approvals({ demo, act, item }: { demo: Demo; act: Action; item: ApprovalItem }) {
  const { policy } = demo.state!.config;
  const staff = useStaff();
  const presenter = demo.api.auth.kind !== "staff";
  const approvers = item.kind === "redemption" ? policy.approvers.filter((a) => a.id === policy.redemptionApproverId) : policy.approvers;
  const approve = (approverId?: string) => (item.kind === "mint" ? demo.api.approveMint(item.id, approverId) : demo.api.approveRedemption(item.id, approverId));
  const verdict = !presenter && staff ? verdictFor(item, staff.user, policy) : null;

  return (
    <>
      <p className="story-count">
        <b>{item.approvals.filter((a) => !isPolicy(a)).length}</b> of <b>{item.requiredApprovals}</b> {plural(item.requiredApprovals, "approval")} given
      </p>
      <div className="story-actions">
        {presenter
          ? approvers.map((a) => {
              const done = item.approvals.some((x) => x.approverId === a.id);
              return (
                <button
                  key={a.id}
                  className={`btn key${done ? " turned" : ""}`}
                  disabled={done || act.busy !== null || (demo.api.auth.kind === "presenter" && !APPROVER_TOKENS[a.id])}
                  onClick={() => act.run(`approve-${a.id}`, async () => void (await approve(a.id)))}
                >
                  <Icon name={done ? "check" : "keys"} size={17} />
                  {done ? `${a.label} approved` : act.busy === `approve-${a.id}` ? "Approving…" : `Approve as ${a.label}`}
                </button>
              );
            })
          : verdict && (
              <button className="btn key" disabled={!verdict.canApprove || act.busy !== null} onClick={() => act.run("approve", async () => void (await approve()))}>
                <Icon name="keys" size={17} />
                Approve as {staff!.user.displayName}
              </button>
            )}
      </div>
      {verdict && <p className={`hint tone-${verdict.tone}`}>{verdict.note}</p>}
      {!presenter && !verdict?.canApprove && (
        <p className="fine">
          The other officer signs in at the <Link href="/console">issuer console</Link>, on their own device if you like. This page follows along.
        </p>
      )}
    </>
  );
}

/* ───────────────────────────────────────────────────────────── the story */

function Story({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { config } = state;
  const { policy } = config;
  const symbol = config.token.symbol;
  const act = useAction();
  // The presenter and a story act without a login; only a staff login needs the admin role here.
  const presenter = demo.api.auth.kind !== "staff";

  const [storyId, setStoryId] = useState<string | null>(() => readPref(STORY_PREF));
  const [name, setName] = useState(NAMES[0]);
  const [after, setAfter] = useState<"break" | "finale" | null>(null);
  const [cheats, setCheats] = useState<{ unbacked?: EventMap["guard.unbacked_mint.rejected"]; listedId?: string; frozen?: boolean; freezeTx?: string }>({});

  const customer: Customer | null = state.customers.find((c) => c.id === storyId) ?? null;
  const identity = customer ? demo.identities[customer.walletAddress.toLowerCase()] : undefined;
  const mint: MintRequest | null = useMemo(() => newest(state.mintRequests.filter((m) => m.customerId === customer?.id)), [state.mintRequests, customer?.id]);
  const redemption: Redemption | null = useMemo(() => newest(state.redemptions.filter((r) => r.customerId === customer?.id)), [state.redemptions, customer?.id]);
  const held = customer ? (demo.walletCents[customer.walletAddress.toLowerCase()] ?? 0) : 0;
  const listed = cheats.listedId ? (state.customers.find((c) => c.id === cheats.listedId) ?? null) : null;

  // Three sizes of payment, one in each band of the written policy, each card saying where its band ends:
  // up to the policy limit, no officer; up to the dual-approval line, one; above it, two. The largest is
  // 2.5 times that line, so cashing out half of it (the default) is still above the redemption line and
  // shows the treasury officer's approval too.
  const sizes = useMemo(() => {
    const auto = policy.autoApproveMaxCents || 1_000_00;
    const dual = policy.dualApprovalThresholdCents || 10_000_00;
    return [
      { cents: auto, note: `${sgdShort(auto)} or less: no officer` },
      { cents: Math.round(dual / 2), note: `up to ${sgdShort(dual)}: one officer` },
      { cents: Math.round(dual * 2.5), note: `over ${sgdShort(dual)}: two officers` },
    ];
  }, [policy]);
  // One person playing every officer (the presenter, or a guided-demo story) starts on the amount that
  // shows dual control. Alone with a staff login, the amount that needs nobody else is the one that finishes.
  const [payCents, setPayCents] = useState(() => (presenter ? sizes[2].cents : sizes[0].cents));
  const [redeemShare, setRedeemShare] = useState(0.5);
  const redeemCents = Math.max(100, Math.floor((held * redeemShare) / 100) * 100);

  let chapter: Chapter;
  if (!customer || customer.status !== "active") chapter = "onboard";
  else if (!mint || MINT_OVER.has(mint.status)) chapter = "deposit";
  else if (mint.status === "awaiting_approval") chapter = "approve";
  else if (mint.status !== "completed") chapter = "minting";
  else if (redemption && !REDEMPTION_OVER.has(redemption.status)) chapter = "redeeming";
  else if (redemption?.status === "completed") chapter = after ?? "redeemed";
  else chapter = "minted";
  const at = RAIL_AT[chapter];

  const startOver = () => {
    writePref(STORY_PREF, null);
    setStoryId(null);
    setAfter(null);
    setCheats({});
    setName(NAMES[(NAMES.indexOf(name) + 1) % NAMES.length]);
    act.clear();
  };

  const onboard = () =>
    act.run("onboard", async () => {
      const legalName = name.trim();
      if (!legalName) throw new Error("Give the partner a name first.");
      const wallet = createWallet();
      const { account, accountSecret } = await bank.openAccount(legalName);
      await bank.fund(account.id, accountSecret, STARTING_CASH_CENTS);
      demo.rememberIdentity(wallet.address, { privateKey: wallet.privateKey, bankAccountId: account.id, accountSecret });
      const { customer: created, storyKey } = await demo.api.createCustomer({ legalName, country: "SG", walletAddress: wallet.address, bankAccountId: account.id });
      if (storyKey) setStoryKey(storyKey);
      writePref(STORY_PREF, created.id);
      setStoryId(created.id);
    });

  const pay = () =>
    act.run("pay", async () => {
      if (!customer?.virtualAccountNumber || !identity) throw new Error("This partner's bank login lives in another browser. Start over to make one here.");
      await bank.transfer(identity.accountSecret, {
        fromAccountId: identity.bankAccountId,
        toVirtualAccountNumber: customer.virtualAccountNumber,
        amountCents: payCents,
        reference: `Buy ${symbol}`,
      });
    });

  const redeem = () =>
    act.run("redeem", async () => {
      if (!customer || !identity?.privateKey) throw new Error("This partner's wallet lives in another browser. Start over to make one here.");
      const permit = await signRedemptionPermit(config, config.roles.minter, identity.privateKey, redeemCents);
      await demo.api.redeem({ customerId: customer.id, amountCents: redeemCents, permit });
    });

  const cheatUnbacked = () =>
    act.run("unbacked", async () => {
      const refused = await demo.api.unbackedMint(1_000_000_00);
      setCheats((c) => ({ ...c, unbacked: refused }));
    });

  const cheatListed = () =>
    act.run("listed", async () => {
      const sample = await demo.api.sampleListedWallet();
      const { account, accountSecret } = await bank.openAccount("Sanctions test applicant");
      demo.rememberIdentity(sample.address, { privateKey: null, bankAccountId: account.id, accountSecret });
      const { customer: created, storyKey } = await demo.api.createCustomer({ legalName: "Sanctions test applicant", country: "SG", walletAddress: sample.address, bankAccountId: account.id });
      if (storyKey) setStoryKey(storyKey);
      setCheats((c) => ({ ...c, listedId: created.id }));
    });

  const cheatFreeze = (freeze: boolean) =>
    act.run("freeze", async () => {
      if (!customer) return;
      const { txHash } = await (freeze ? demo.api.freeze(customer.walletAddress) : demo.api.unfreeze(customer.walletAddress));
      setCheats((c) => ({ ...c, frozen: freeze, freezeTx: txHash }));
    });

  const busy = act.busy !== null;
  const stepOf = (n: number, label: string) => `Step ${n} of ${RAIL.length} · ${label}`;

  let card: ReactNode;
  switch (chapter) {
    case "onboard":
      card = (
        <Card
          key="onboard"
          step={stepOf(1, "Onboard")}
          title="Meet your first partner"
          lead={
            <>
              A business wants Singapore dollars it can move on a blockchain. Before it holds a single coin, the issuer has
              to know who it is: its name and its wallet are checked against {config.sanctions.entryCount.toLocaleString("en-SG")} entries on the live{" "}
              <SanctionsListLink>{config.sanctions.source} sanctions list</SanctionsListLink>.
            </>
          }
        >
          <label className="story-field">
            The partner's legal name
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" disabled={busy} />
          </label>
          <div className="story-actions">
            <button className="btn primary" onClick={onboard} disabled={busy || !config.sanctions.loaded}>
              {act.busy === "onboard" ? "Opening their account and screening…" : "Onboard and screen them"}
              <Icon name="arrow" size={17} />
            </button>
          </div>
          {!config.sanctions.loaded && <Outcome tone="stop">The sanctions list is not loaded yet, so nobody can be onboarded. That is deliberate: the issuer fails closed.</Outcome>}
          {customer?.status === "blocked" && <Outcome tone="stop">{customer.legalName} was blocked by the sanctions screen. Change the name and try again.</Outcome>}
        </Card>
      );
      break;

    case "deposit":
      card = (
        <Card
          key="deposit"
          step={stepOf(2, "Pay in")}
          title={<>{customer!.legalName} pays in Singapore dollars</>}
          lead={
            <>
              An ordinary bank transfer to the deposit number that is theirs alone, <span className="mono">{customer!.virtualAccountNumber}</span>. No coin
              exists yet, and none will until this cash is sitting in the trust account. Pick how much: the amount decides who has to say yes.
            </>
          }
        >
          <Outcome>
            Cleared. Wallet <span className="mono">{short(customer!.walletAddress, 5)}</span> and the name were checked against the sanctions list, and the bank gave them a deposit number.
          </Outcome>
          <Choices options={sizes} value={payCents} onChange={setPayCents} disabled={busy} />
          <div className="story-actions">
            <button className="btn primary" onClick={pay} disabled={busy || !identity}>
              {act.busy === "pay" ? "Sending…" : `Send ${sgdShort(payCents)} from their bank`}
              <Icon name="arrow" size={17} />
            </button>
          </div>
          {mint && MINT_OVER.has(mint.status) && <Outcome tone="stop">The last payment was {mint.status}{mint.failureReason ? `: ${mint.failureReason}` : ""}. The cash went back; send another.</Outcome>}
        </Card>
      );
      break;

    case "approve": {
      const item = fromMint(mint!);
      card = (
        <Card
          key="approve"
          step={stepOf(3, "Approve")}
          title={item.requiredApprovals > 1 ? "Two people have to say yes" : "A person has to say yes"}
          lead={
            <>
              {sgd(mint!.amountCents)} has arrived and passed every automatic check. {policyReason(item, policy)} Until then the cash waits in the trust account
              and <b>not one coin exists</b>: look at the two figures below.
            </>
          }
        >
          <Approvals demo={demo} act={act} item={item} />
        </Card>
      );
      break;
    }

    case "minting":
      card = (
        <Card
          key="minting"
          step={stepOf(4, "Mint")}
          title="Proof first, then the coins"
          lead={
            <>
              The issuer publishes proof of the cash on the blockchain. Only then does it create the coins, and the contract itself refuses to create
              more than has been proven. Watch the line below light up, one real transaction at a time.
            </>
          }
        >
          <ul className="story-ticks">
            <li className={mint!.approvals.length > 0 ? "done" : ""}>
              <Icon name="check" size={15} />
              {mint!.approvalMode === "policy" ? "Approved by the written policy: small enough to need no officer" : `Approved by ${mint!.approvals.filter((a) => !isPolicy(a)).length} ${plural(mint!.approvals.filter((a) => !isPolicy(a)).length, "officer")}`}
            </li>
            <li className={mint!.attestationTxHash ? "done" : ""}>
              <Icon name="check" size={15} />
              Proof of cash on-chain {mint!.attestationTxHash && <TxLink hash={mint!.attestationTxHash} chain={config.chain} />}
            </li>
            <li className={mint!.mintTxHash ? "done" : ""}>
              <Icon name="check" size={15} />
              Coins created {mint!.mintTxHash && <TxLink hash={mint!.mintTxHash} chain={config.chain} />}
            </li>
          </ul>
        </Card>
      );
      break;

    case "minted":
      card = (
        <Card
          key="minted"
          step={stepOf(5, "Cash out")}
          title={
            <>
              {sgd(mint!.amountCents)} became {amount(mint!.amountCents)} {symbol}
            </>
          }
          lead={
            <>
              Look below: cash in the trust account and coins in existence rose together, and they match. The coins sit in the partner's own wallet, where
              only they can move them. Now run it backwards: they ask for some of their cash back.
            </>
          }
        >
          <Outcome>
            Wallet <span className="mono">{short(customer!.walletAddress, 5)}</span> holds{" "}
            <b>
              {amount(held)} {symbol}
            </b>
            , read by this browser straight from the chain.
            {mint!.mintTxHash && (
              <>
                {" "}
                <TxLink hash={mint!.mintTxHash} chain={config.chain}>
                  See the coins created on {explorerName(config.chain)}
                </TxLink>
              </>
            )}
          </Outcome>
          <div className="story-choices" role="group" aria-label="How much to redeem">
            {[
              [0.25, "a quarter"],
              [0.5, "half"],
              [1, "all of it"],
            ].map(([share, word]) => (
              <button key={word} type="button" className="story-choice" aria-pressed={redeemShare === share} onClick={() => setRedeemShare(share as number)} disabled={busy}>
                <b>{sgdShort(Math.max(100, Math.floor((held * (share as number)) / 100) * 100))}</b>
                <small>{word}</small>
              </button>
            ))}
          </div>
          <div className="story-actions">
            <button className="btn primary" onClick={redeem} disabled={busy || held === 0 || !identity?.privateKey}>
              {act.busy === "redeem" ? "Signing in their wallet…" : `Sign and redeem ${sgdShort(redeemCents)}`}
              <Icon name="arrow" size={17} />
            </button>
          </div>
          {redeemCents > policy.redemptionApprovalThresholdCents && <p className="fine">Above {sgdShort(policy.redemptionApprovalThresholdCents)}, the treasury officer has to approve a redemption.</p>}
        </Card>
      );
      break;

    case "redeeming":
      card = (
        <Card
          key="redeeming"
          step={stepOf(5, "Cash out")}
          title="The coins are destroyed before any cash leaves"
          lead={
            <>
              The partner signed the request inside their own wallet. The issuer collects the coins and holds them, destroys them, and only then releases the
              cash. The order is the safeguard: there is never a moment when both the coins and the cash are out.
            </>
          }
        >
          {redemption!.status === "awaiting_approval" ? (
            <Approvals demo={demo} act={act} item={fromRedemption(redemption!)} />
          ) : (
            <ul className="story-ticks">
              <li className={redemption!.status !== "requested" ? "done" : ""}>
                <Icon name="check" size={15} />
                Coins collected and held by the issuer {redemption!.collectTxHash && <TxLink hash={redemption!.collectTxHash} chain={config.chain} />}
              </li>
              <li className={["burned", "paid_out", "completed"].includes(redemption!.status) ? "done" : ""}>
                <Icon name="check" size={15} />
                Coins destroyed on-chain {redemption!.burnTxHash && <TxLink hash={redemption!.burnTxHash} chain={config.chain} />}
              </li>
              <li className={["paid_out", "completed"].includes(redemption!.status) ? "done" : ""}>
                <Icon name="check" size={15} />
                Cash paid to the partner's bank
              </li>
            </ul>
          )}
        </Card>
      );
      break;

    case "redeemed":
      card = (
        <Card
          key="redeemed"
          step={stepOf(6, "Try to cheat")}
          title="And back again"
          lead={
            <>
              {sgd(redemption!.amountCents)} is back in {customer!.legalName}'s bank account and {amount(redemption!.amountCents)} {symbol} no longer exist. Cash and coins
              still match, to the cent. That is the whole promise. The last question is the one a regulator asks: what stops the issuer from cheating?
            </>
          }
        >
          {redemption!.burnTxHash && (
            <Outcome>
              Destroyed on the public chain, for anyone to check:{" "}
              <TxLink hash={redemption!.burnTxHash} chain={config.chain}>
                See the coins destroyed on {explorerName(config.chain)}
              </TxLink>
            </Outcome>
          )}
          <div className="story-actions">
            <button className="btn primary" onClick={() => setAfter("break")}>
              Try to break it
              <Icon name="arrow" size={17} />
            </button>
            <button className="btn ghost" onClick={() => setAfter("finale")}>
              Skip to the end
            </button>
          </div>
        </Card>
      );
      break;

    case "break":
      card = (
        <Card
          key="break"
          step={stepOf(6, "Try to cheat")}
          title="Try to cheat"
          lead={
            <>
              Three things an issuer must never be able to do quietly. Each button really tries it, against the running contract and the live sanctions list.
              Nothing here is a canned message.
            </>
          }
        >
          <div className="story-cheats">
            <div className="story-cheat">
              {/* The same actions as the console's Controls, in the same colours: red where it would destroy or lock. */}
              <button className="btn danger" onClick={cheatUnbacked} disabled={busy}>
                <Icon name="flame" size={16} />
                {act.busy === "unbacked" ? "Trying…" : "Create S$1,000,000 of coins with no cash"}
              </button>
              {cheats.unbacked && (
                <Outcome tone="stop">
                  Refused by the contract itself. Proven cash {sgd(cheats.unbacked.attestedReservesCents)}, coins {sgd(cheats.unbacked.totalSupplyCents)}: there is no room for a million more.{" "}
                  <span className="mono">{cheats.unbacked.revertReason}</span>
                  {cheats.unbacked.txHash && (
                    <>
                      {" "}
                      <TxLink hash={cheats.unbacked.txHash} chain={config.chain}>
                        See the refused transaction
                      </TxLink>
                    </>
                  )}
                </Outcome>
              )}
            </div>
            <div className="story-cheat">
              <button className="btn" onClick={cheatListed} disabled={busy}>
                <Icon name="shield" size={16} />
                {act.busy === "listed" ? "Screening…" : "Onboard a wallet that is on the sanctions list"}
              </button>
              {listed?.status === "blocked" && (
                <Outcome tone="stop">
                  Blocked. Wallet <span className="mono">{short(listed.walletAddress, 5)}</span> is on the list
                  {listed.screening?.walletListedName ? ` under “${listed.screening.walletListedName}”` : ""}. It got no deposit number, so it can never be paid a coin.{" "}
                  <SanctionsListLink query={listed.walletAddress}>See it on the list</SanctionsListLink>
                </Outcome>
              )}
            </div>
            <div className="story-cheat">
              <button className={`btn ${cheats.frozen ? "primary" : "danger"}`} onClick={() => cheatFreeze(!cheats.frozen)} disabled={busy}>
                <Icon name="snow" size={16} />
                {act.busy === "freeze" ? "Sending…" : cheats.frozen ? "Unfreeze the partner's wallet" : "Freeze the partner's wallet"}
              </button>
              {cheats.frozen !== undefined && (
                <Outcome tone={cheats.frozen ? "stop" : "good"}>
                  {cheats.frozen
                    ? `Frozen on-chain. ${customer!.legalName}'s coins cannot move until compliance lifts it: the power a court order needs.`
                    : "Unfrozen. The wallet works again."}
                  {cheats.freezeTx && (
                    <>
                      {" "}
                      <TxLink hash={cheats.freezeTx} chain={config.chain}>
                        See it on {explorerName(config.chain)}
                      </TxLink>
                    </>
                  )}
                </Outcome>
              )}
            </div>
          </div>
          <div className="story-actions">
            <button className="btn primary" onClick={() => setAfter("finale")} disabled={busy}>
              Finish
              <Icon name="arrow" size={17} />
            </button>
          </div>
          {!presenter && <p className="fine">These are administrator controls, so they need a login with the admin role.</p>}
        </Card>
      );
      break;

    default:
      card = (
        <Card
          key="finale"
          step="The whole machine"
          title="That is everything a stablecoin issuer does"
          lead={
            <>
              A partner was screened, paid in cash, was approved by the people the policy names, and received coins that the contract would not have created
              without proof. Then it ran backwards. Every step was a real bank movement or a real transaction, and the two figures below never disagreed.
            </>
          }
        >
          <div className="story-doors">
            <Link className="story-door" href="/partner">
              <Icon name="code" size={18} />
              <b>Do it with an API key</b>
              <small>the same flow, as a partner's own system would run it</small>
            </Link>
            <Link className="story-door" href="/console">
              <Icon name="keys" size={18} />
              <b>Open the issuer console</b>
              <small>the issuer's books live, the approval queue, partners and the emergency controls</small>
            </Link>
          </div>
          <div className="story-actions">
            <button className="btn ghost" onClick={startOver}>
              <Icon name="spark" size={15} />
              Run it again with a new partner
            </button>
          </div>
        </Card>
      );
  }

  return (
    <main className="story">
      <header className="story-head">
        <ol className="story-rail" aria-label="Progress">
          {RAIL.map((r, i) => (
            <li key={r.label} className={i < at ? "done" : i === at ? "current" : ""} aria-current={i === at ? "step" : undefined}>
              <span className="story-dot" aria-hidden="true">
                <Icon name={i < at ? "check" : r.icon} size={15} />
              </span>
              {r.label}
            </li>
          ))}
        </ol>
        {storyId && (
          <button type="button" className="btn ghost small" onClick={startOver} disabled={busy}>
            <Icon name="spark" size={14} />
            Start over
          </button>
        )}
      </header>

      {act.error && <Alert text={act.error} onClose={act.clear} />}
      <AnimatePresence mode="wait">{card}</AnimatePresence>

      <Balance demo={demo} />
      <Stage demo={demo} customerId={customer?.id ?? null} />

      <details className="story-receipts">
        <summary>
          <Icon name="eye" size={15} />
          Show the receipts: every block, event and ledger entry behind what you just saw
        </summary>
        <Blocks demo={demo} />
        <div className="split">
          <Feed demo={demo} />
          <Books demo={demo} />
        </div>
      </details>
    </main>
  );
}

/** The page's title and one line, as the issuer console and the partner portal have; `aside` on the right. */
function DemoHead({ aside }: { aside?: ReactNode }) {
  return (
    <header className={`page-head${aside ? " portal-head" : ""}`}>
      <div>
        <h1>Guided demo</h1>
        <p>The whole story, one press at a time: a partner joins, pays in cash, receives coins and cashes out.</p>
      </div>
      {aside}
    </header>
  );
}

function StoryPage({ auth }: { auth: Auth }) {
  const demo = useDemo(auth);
  const coin = demo.state?.config.brand.coinName;
  useEffect(() => {
    document.title = coin ? `${coin}: the guided demo` : "The guided demo";
  }, [coin]);
  return (
    <div className="app">
      <Nav />
      {/* Which chain, said where the story starts: every coin in it is real on that chain. */}
      <DemoHead aside={demo.state ? <ChainBadge demo={demo} /> : undefined} />
      {demo.state ? (
        <Story demo={demo} />
      ) : (
        <Waiting offline={demo.link === "offline"} refused={demo.refused} what="Loading the live state of the bank, the books and the blockchain." />
      )}
    </div>
  );
}

/**
 * The guided demo: the whole story, one press at a time, with no login anywhere. On the local demo
 * it runs as the presenter. Everywhere else it runs as a guided-demo story: this browser's key, from
 * the first partner it onboards, gives power over that story's own partners and nothing else
 * (services/issuer/src/story.ts), and the page sees the issuer's totals plus only its own partners.
 */
export function DemoPage() {
  const key = useStoryKey();
  const auth = useMemo<Auth>(() => (PRESENTER_MODE ? { kind: "presenter" } : { kind: "story", key }), [key]);
  // Kept mounted when the key arrives: the story carries on, and only its data source changes.
  return <StoryPage key={auth.kind} auth={auth} />;
}
