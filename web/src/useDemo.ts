import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppState, BlockInfo, DemoEvent, Hex } from "../../shared/types";
import { ApiFailure, authKey, bank, issuerApi, type Auth, type IssuerApi } from "./api";
import { openEventSource } from "./sse";
import { loadIdentities, readBalanceCents, saveIdentity, type Identity } from "./wallet";

export type Link = "connecting" | "live" | "offline";

export interface Demo {
  state: AppState | null;
  events: DemoEvent[]; // oldest first, never includes chain.block
  blocks: BlockInfo[]; // oldest first; blocks holding our transactions are kept longest
  /** Lowercase hashes of every transaction of ours this page has heard about. */
  ourTx: Set<string>;
  link: Link;
  /** Set when the issuer answered but refused this page's credentials (401 or 403). */
  refused: string | null;
  api: IssuerApi;
  identities: Record<string, Identity>;
  rememberIdentity: (address: Hex, identity: Identity) => void;
  /** Token balances read by this browser directly from the chain, keyed by lowercase address. */
  walletCents: Record<string, number>;
  /** Customer bank balances read from the bank with the customer's own secret, keyed by bank account id. */
  bankCents: Record<string, number>;
  refresh: () => Promise<void>;
}

const MAX_EVENTS = 400;
const MAX_BLOCKS = 40;

/** Every transaction hash an event of ours carries. */
function txHashesOf(event: DemoEvent): string[] {
  const d = event.data as unknown as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["txHash", "returnTxHash"]) {
    const v = d[key];
    if (typeof v === "string" && v.startsWith("0x")) out.push(v.toLowerCase());
  }
  const nested = (d.mintRequest ?? d.redemption) as Record<string, unknown> | undefined;
  if (nested) {
    for (const key of ["attestationTxHash", "mintTxHash", "collectTxHash", "burnTxHash", "returnTxHash"]) {
      const v = nested[key];
      if (typeof v === "string" && v.startsWith("0x")) out.push(v.toLowerCase());
    }
  }
  return out;
}

/** Drops the oldest blocks first, but keeps blocks that hold our transactions while there is room. */
function trimBlocks(blocks: BlockInfo[], ours: Set<string>, max: number): BlockInfo[] {
  if (blocks.length <= max) return blocks;
  const isOurs = (b: BlockInfo) => b.txHashes.some((h) => ours.has(h.toLowerCase()));
  let excess = blocks.length - max;
  const kept: BlockInfo[] = [];
  blocks.forEach((b, i) => {
    const newest = i === blocks.length - 1;
    if (excess > 0 && !newest && !isOurs(b)) {
      excess--;
      return;
    }
    kept.push(b);
  });
  return kept.slice(-max);
}

export function useDemo(auth: Auth): Demo {
  const key = authKey(auth);
  // Rebuilt only when the identity changes, not on every render of the caller.
  const api = useMemo(() => issuerApi(auth), [key]);

  const [state, setState] = useState<AppState | null>(null);
  const [events, setEvents] = useState<DemoEvent[]>([]);
  const [blocks, setBlocks] = useState<BlockInfo[]>([]);
  const [link, setLink] = useState<Link>("connecting");
  const [refused, setRefused] = useState<string | null>(null);
  const [identities, setIdentities] = useState<Record<string, Identity>>(() => loadIdentities());
  const [walletCents, setWalletCents] = useState<Record<string, number>>({});
  const [bankCents, setBankCents] = useState<Record<string, number>>({});
  const [ourTx, setOurTx] = useState<Set<string>>(() => new Set());

  const seq = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const booted = useRef(false);
  const ours = useRef(new Set<string>());

  const remember = useCallback((list: DemoEvent[]) => {
    let added = false;
    for (const e of list) {
      for (const h of txHashesOf(e)) {
        if (!ours.current.has(h)) {
          ours.current.add(h);
          added = true;
        }
      }
    }
    if (added) setOurTx(new Set(ours.current));
  }, []);

  const refresh = useCallback(async () => {
    const next = await api.state();
    // The issuer restarted with a fresh database: start this page over rather than mix two runs.
    if (booted.current && next.lastSeq < seq.current) {
      window.location.reload();
      return;
    }
    setState(next);
  }, [api]);

  // Coalesce bursts: while a refetch is pending, later events join it instead of postponing it.
  const scheduleRefresh = useCallback(() => {
    if (timer.current !== undefined) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      refresh().catch(() => setLink("offline"));
    }, 150);
  }, [refresh]);

  // Boot: load the snapshot (retrying until the issuer is up), then follow the live stream.
  useEffect(() => {
    let closeStream: (() => void) | undefined;
    let retry: number | undefined;
    let cancelled = false;
    booted.current = false;
    seq.current = 0;

    const boot = async () => {
      try {
        const first = await api.state();
        if (cancelled) return;
        setRefused(null);
        setState(first);
        setEvents(first.recentEvents);
        remember(first.recentEvents);
        // Signing in as someone else re-reads the snapshot under the new login; the blocks already
        // seen stay, so the strip does not start over.
        setBlocks((prev) =>
          prev.some((b) => b.number === first.latestBlock.number)
            ? prev
            : trimBlocks([...prev, first.latestBlock].sort((a, b) => a.number - b.number), ours.current, MAX_BLOCKS),
        );
        seq.current = first.lastSeq;
        booted.current = true;
        setLink("live");
        closeStream = openEventSource(
          api.streamUrl(first.lastSeq),
          (event) => {
            if (event.type === "chain.block") {
              const block = event.data;
              setBlocks((prev) =>
                prev.some((b) => b.number === block.number)
                  ? prev
                  : trimBlocks([...prev, block].sort((a, b) => a.number - b.number), ours.current, MAX_BLOCKS),
              );
              return;
            }
            if (event.seq <= seq.current) return; // replayed after a reconnect
            seq.current = event.seq;
            remember([event]);
            setEvents((prev) => [...prev, event].slice(-MAX_EVENTS));
            scheduleRefresh();
          },
          (status) => {
            setLink(status === "live" ? "live" : "offline");
            // On a drop, one state read tells a dead issuer from an expired login (a 401 ends the session).
            scheduleRefresh();
          },
        );
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiFailure && (e.status === 401 || e.status === 403)) setRefused(e.message);
        setLink("offline");
        retry = window.setTimeout(boot, 2000);
      }
    };
    void boot();

    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      window.clearTimeout(timer.current);
      timer.current = undefined;
      closeStream?.();
    };
  }, [api, scheduleRefresh, remember]);

  const rememberIdentity = useCallback((address: Hex, identity: Identity) => {
    setIdentities(saveIdentity(address, identity));
  }, []);

  // Independent reads: wallet balances from the chain, customer bank balances from the bank.
  const latestBlock = blocks.length ? blocks[blocks.length - 1].number : 0;
  const customers = state?.customers;
  const config = state?.config;
  const lastSeq = state?.lastSeq ?? 0;

  useEffect(() => {
    if (!config || !customers?.length) return;
    let cancelled = false;
    const addresses = new Set<Hex>();
    for (const c of customers) {
      addresses.add(c.walletAddress);
      for (const w of c.wallets ?? []) addresses.add(w.address);
    }
    Promise.all(
      [...addresses].map(async (address) => {
        try {
          return [address.toLowerCase(), await readBalanceCents(config, address)] as const;
        } catch {
          return null;
        }
      }),
    ).then((rows) => {
      if (cancelled) return;
      const next: Record<string, number> = {};
      for (const row of rows) if (row) next[row[0]] = row[1];
      setWalletCents((prev) => ({ ...prev, ...next }));
    });
    return () => {
      cancelled = true;
    };
  }, [config, customers, latestBlock]);

  useEffect(() => {
    if (!customers?.length) return;
    let cancelled = false;
    Promise.all(
      customers.map(async (c) => {
        const identity = identities[c.walletAddress.toLowerCase()];
        if (!identity) return null;
        try {
          const { account } = await bank.account(identity.bankAccountId, identity.accountSecret);
          return [account.id, account.balanceCents] as const;
        } catch {
          return null;
        }
      }),
    ).then((rows) => {
      if (cancelled) return;
      const next: Record<string, number> = {};
      for (const row of rows) if (row) next[row[0]] = row[1];
      setBankCents((prev) => ({ ...prev, ...next }));
    });
    return () => {
      cancelled = true;
    };
  }, [customers, identities, lastSeq]);

  return { state, events, blocks, ourTx, link, refused, api, identities, rememberIdentity, walletCents, bankCents, refresh };
}
