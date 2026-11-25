/**
 * Sanctions screening against the real OFAC SDN list.
 *
 * Files (all published by the U.S. Treasury):
 *   sdn.csv           the designated persons and entities, with programs and remarks
 *   alt.csv           aliases ("a.k.a.", "f.k.a.")
 *   sdn_comments.csv  overflow of long remarks, which is where many crypto addresses end up
 *
 * The list is downloaded on startup, cached on disk and refreshed once it is older than 24h.
 * Screening fails closed: when no usable list is loaded, `screen` throws and nobody gets through.
 */
import fs from "node:fs";
import path from "node:path";
import type { Hex, SanctionsEntry, SanctionsListInfo, SanctionsPage, ScreeningHit, ScreeningResult } from "../../../shared/types.ts";
import type { IssuerConfig } from "./config.ts";
import { SanctionsUnavailableError, errorMessage } from "./errors.ts";

interface ListedName {
  /** Display name: the primary SDN name, plus the alias when the match is on an alias. */
  display: string;
  program: string;
  entNum: number;
  /** Ids of the name's words in `LoadedList.words`. */
  wordIds: number[];
  /** The words sorted and joined: equal keys mean the same name in any word order. */
  key: string;
}

interface ListedWallet {
  listedName: string;
  program: string;
  symbol: string;
}

/** An entry as the list browser shows it, with one lowercase string to search. */
interface BrowseEntry extends SanctionsEntry {
  haystack: string;
}

interface LoadedList {
  fetchedAt: Date;
  url: string;
  entryCount: number;
  names: ListedName[];
  /** Every distinct word that appears in a listed name, and how much each counts. */
  words: string[];
  wordWeights: Float32Array;
  wallets: Map<string, ListedWallet>;
  /** First 0x address in list order, preferring one listed under ETH. */
  sampleWallet: { address: Hex; listedName: string } | null;
  /** Every entry, sorted by name, for the list browser. */
  browse: BrowseEntry[];
  withCrypto: number;
}

const ENTRY_TYPES: Record<string, SanctionsEntry["type"]> = { individual: "individual", vessel: "vessel", aircraft: "aircraft" };
const SHOWN_ALIASES = 4;

/** Words that say nothing about who somebody is; they count for little in a name match. */
const LOW_INFORMATION = new Set([
  "PTE", "LTD", "LIMITED", "LLC", "INC", "CORP", "CORPORATION", "CO", "COMPANY", "SA", "SARL", "GMBH", "AG", "BV", "NV",
  "PLC", "LLP", "LP", "OOO", "ZAO", "OAO", "JSC", "PJSC", "FZE", "FZCO", "SDN", "BHD", "PVT", "PRIVATE",
  "THE", "OF", "AND", "DE", "LA", "EL", "AL", "BIN", "BINTI", "BINTE", "IBN", "BEN", "ABU",
  "TRADING", "GROUP", "HOLDING", "HOLDINGS", "INTERNATIONAL", "GENERAL", "ENTERPRISE", "ENTERPRISES", "SERVICES",
]);
const LOW_INFORMATION_WEIGHT = 0.25;
/** Two different tokens only count as the same word when they are this similar. */
const TOKEN_SIMILARITY_FLOOR = 0.85;
const MAX_HITS = 10;

/* ───────────── CSV ───────────── */

/** Minimal RFC-4180 reader: quoted fields, doubled quotes, line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (c !== "\u001a") {
      field += c; // \u001a is the DOS end-of-file marker OFAC still appends
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0]?.trim());
}

/** OFAC writes "-0-" for an empty field. */
function clean(value: string | undefined): string {
  const v = (value ?? "").trim();
  return v === "-0-" ? "" : v;
}

/* ───────────── Name matching ───────────── */

export function normaliseName(name: string): string[] {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const matchedA = new Array<boolean>(la).fill(false);
  const matchedB = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const from = Math.max(0, i - window);
    const to = Math.min(lb - 1, i + window);
    for (let j = from; j <= to; j++) {
      if (!matchedB[j] && a[i] === b[j]) {
        matchedA[i] = true;
        matchedB[j] = true;
        matches++;
        break;
      }
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < la; i++) {
    if (!matchedA[i]) continue;
    while (!matchedB[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  const jaro = (matches / la + matches / lb + (matches - transpositions / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < 4 && prefix < la && prefix < lb && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/** 1 for the same word, a Jaro-Winkler score for near-identical longer words, otherwise 0. */
function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 4 || b.length < 4) return 0;
  const score = jaroWinkler(a, b);
  return score >= TOKEN_SIMILARITY_FLOOR ? score : 0;
}

const weight = (token: string) => (LOW_INFORMATION.has(token) ? LOW_INFORMATION_WEIGHT : 1);

/**
 * Symmetric, order-independent name score in 0..1: every word of each name is matched to its
 * best counterpart in the other name, weighted so that "PTE LTD" and the like barely count.
 * Extra or missing words on either side pull the score down.
 */
function scoreAgainst(
  queryWeights: number[],
  /** similarities[q][wordId]: similarity of query word q to every distinct word on the list */
  similarities: Float32Array[],
  listedWordIds: number[],
  wordWeights: Float32Array,
): number {
  let total = 0;
  let totalWeight = 0;
  for (let q = 0; q < similarities.length; q++) {
    const row = similarities[q];
    let best = 0;
    for (const id of listedWordIds) if (row[id] > best) best = row[id];
    total += queryWeights[q] * best;
    totalWeight += queryWeights[q];
  }
  for (const id of listedWordIds) {
    let best = 0;
    for (let q = 0; q < similarities.length; q++) if (similarities[q][id] > best) best = similarities[q][id];
    total += wordWeights[id] * best;
    totalWeight += wordWeights[id];
  }
  return totalWeight === 0 ? 0 : total / totalWeight;
}

/* ───────────── The list ───────────── */

const FILES = ["sdn.csv", "alt.csv", "sdn_comments.csv"] as const;
type FileName = (typeof FILES)[number];

function buildList(files: Record<FileName, string | null>, fetchedAt: Date, url: string): LoadedList {
  if (!files["sdn.csv"]) throw new Error("sdn.csv is missing");
  const sdnRows = parseCsv(files["sdn.csv"]);
  const entries = new Map<number, { name: string; type: SanctionsEntry["type"]; program: string; remarks: string; aliases: string[] }>();
  for (const row of sdnRows) {
    const entNum = Number.parseInt(row[0], 10);
    const name = clean(row[1]);
    if (!Number.isInteger(entNum) || !name || row.length < 12) continue;
    entries.set(entNum, {
      name,
      type: ENTRY_TYPES[clean(row[2]).toLowerCase()] ?? "entity",
      program: clean(row[3]).replace(/\]\s*\[/g, ", "),
      remarks: clean(row[11]),
      aliases: [],
    });
  }
  if (entries.size < 1000) {
    throw new Error(`sdn.csv parsed to only ${entries.size} entries; refusing to treat that as the SDN list`);
  }

  // Long remarks continue in sdn_comments.csv, cut mid-sentence, so they are glued back on.
  if (files["sdn_comments.csv"]) {
    for (const row of parseCsv(files["sdn_comments.csv"])) {
      const entry = entries.get(Number.parseInt(row[0], 10));
      if (entry) entry.remarks += clean(row[1]);
    }
  }

  const names: ListedName[] = [];
  const words: string[] = [];
  const wordIndex = new Map<string, number>();
  const wordId = (word: string): number => {
    let id = wordIndex.get(word);
    if (id === undefined) {
      id = words.length;
      words.push(word);
      wordIndex.set(word, id);
    }
    return id;
  };
  const addName = (entNum: number, display: string, matchOn: string, program: string) => {
    const tokens = normaliseName(matchOn);
    if (tokens.length === 0) return;
    names.push({ display, program, entNum, wordIds: tokens.map(wordId), key: [...tokens].sort().join(" ") });
  };
  for (const [entNum, entry] of entries) addName(entNum, entry.name, entry.name, entry.program);
  if (files["alt.csv"]) {
    for (const row of parseCsv(files["alt.csv"])) {
      const entNum = Number.parseInt(row[0], 10);
      const alias = clean(row[3]);
      const entry = entries.get(entNum);
      if (entry && alias) {
        addName(entNum, `${entry.name} (${clean(row[2]) || "aka"} ${alias})`, alias, entry.program);
        entry.aliases.push(alias);
      }
    }
  }

  const wallets = new Map<string, ListedWallet>();
  let sampleEth: { address: Hex; listedName: string } | null = null;
  let sampleAny: { address: Hex; listedName: string } | null = null;
  const pattern = /Digital Currency Address - ([A-Za-z0-9]+) ([A-Za-z0-9]+)/g;
  const browse: BrowseEntry[] = [];
  let withCrypto = 0;
  for (const [entNum, entry] of entries) {
    // For the list browser: every crypto address it lists, whatever the chain.
    const listedWallets: SanctionsEntry["wallets"] = [];
    for (const match of entry.remarks.matchAll(pattern)) {
      if (!listedWallets.some((w) => w.address === match[2])) listedWallets.push({ symbol: match[1], address: match[2] });
    }
    if (listedWallets.length > 0) withCrypto++;
    browse.push({
      id: entNum,
      name: entry.name,
      type: entry.type,
      program: entry.program,
      aliases: entry.aliases.slice(0, SHOWN_ALIASES),
      aliasCount: entry.aliases.length,
      wallets: listedWallets,
      haystack: [entry.name, ...entry.aliases, ...listedWallets.map((w) => w.address)].join(" | ").toLowerCase(),
    });
  }
  browse.sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const entry of entries.values()) {
    if (!entry.remarks.includes("Digital Currency Address")) continue;
    for (const match of entry.remarks.matchAll(pattern)) {
      const [, symbol, raw] = match;
      // Keep 0x-style (EVM) addresses only, lowercased. Bitcoin, Tron and the rest cannot hold this token.
      if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) continue;
      const address = raw.toLowerCase() as Hex;
      if (!wallets.has(address)) wallets.set(address, { listedName: entry.name, program: entry.program, symbol });
      const sample = { address, listedName: entry.name };
      if (!sampleAny) sampleAny = sample;
      if (!sampleEth && symbol === "ETH") sampleEth = sample;
    }
  }

  return {
    fetchedAt,
    url,
    entryCount: entries.size,
    names,
    words,
    wordWeights: Float32Array.from(words, weight),
    wallets,
    sampleWallet: sampleEth ?? sampleAny,
    browse,
    withCrypto,
  };
}

export class Sanctions {
  private list: LoadedList | null = null;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly config: IssuerConfig["sanctions"],
    private readonly log: (message: string) => void,
  ) {}

  /** True only while a list is in memory and not older than the maximum age. */
  get loaded(): boolean {
    return this.list !== null && Date.now() - this.list.fetchedAt.getTime() <= this.config.maxAgeMs;
  }

  info(): SanctionsListInfo {
    return {
      loaded: this.loaded,
      source: this.config.listName,
      url: this.list?.url ?? `${this.config.sources[0]}sdn.csv`,
      fetchedAt: this.list ? this.list.fetchedAt.toISOString() : null,
      entryCount: this.list?.entryCount ?? 0,
      cryptoAddressCount: this.list?.wallets.size ?? 0,
    };
  }

  /** Loads the cached copy if there is one, refreshes it when stale, and keeps it fresh from then on. */
  async start(): Promise<void> {
    try {
      this.loadFromCache();
    } catch (error) {
      this.log(`sanctions: cached list unusable (${errorMessage(error)})`);
    }
    await this.refreshIfStale();
    this.timer = setInterval(() => void this.refreshIfStale(), this.loaded ? 10 * 60_000 : 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private get metaPath(): string {
    return path.join(this.config.cacheDir, "meta.json");
  }

  private loadFromCache(): void {
    if (!fs.existsSync(this.metaPath)) return;
    const meta = JSON.parse(fs.readFileSync(this.metaPath, "utf8")) as { fetchedAt: string; url: string };
    const files = {} as Record<FileName, string | null>;
    for (const name of FILES) {
      const file = path.join(this.config.cacheDir, name);
      files[name] = fs.existsSync(file) ? fs.readFileSync(file, "latin1") : null;
    }
    this.list = buildList(files, new Date(meta.fetchedAt), meta.url);
    this.log(
      `sanctions: loaded cached ${this.config.listName} list from ${meta.fetchedAt}: ${this.list.entryCount} entries, ${this.list.names.length} names, ${this.list.wallets.size} EVM addresses`,
    );
  }

  private refreshIfStale(): Promise<void> {
    const age = this.list ? Date.now() - this.list.fetchedAt.getTime() : Infinity;
    if (age < this.config.refreshAfterMs) return Promise.resolve();
    this.refreshing ??= this.download()
      .catch((error) => {
        this.lastError = errorMessage(error);
        this.log(
          `sanctions: download failed (${this.lastError}). ${
            this.loaded ? "Keeping the cached list for now." : "No usable list: onboarding and minting are refused (fail closed)."
          }`,
        );
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private async fetchText(url: string): Promise<string> {
    const response = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": "sanctions-list-client/1.0", accept: "text/csv,*/*" },
      signal: AbortSignal.timeout(this.config.downloadTimeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
    // The files are Latin-1; decoding them as such keeps accented names intact.
    return Buffer.from(await response.arrayBuffer()).toString("latin1");
  }

  private async download(): Promise<void> {
    let failure: unknown = new Error("no sanctions source configured");
    for (const source of this.config.sources) {
      // The list service that treasury.gov redirects to names its files in upper case.
      const fileUrl = (name: FileName) => `${source}${source.includes("sanctionslistservice") ? name.toUpperCase() : name}`;
      try {
        const sdnUrl = fileUrl("sdn.csv");
        const files = { "sdn.csv": await this.fetchText(sdnUrl), "alt.csv": null, "sdn_comments.csv": null } as Record<
          FileName,
          string | null
        >;
        for (const optional of ["alt.csv", "sdn_comments.csv"] as const) {
          try {
            files[optional] = await this.fetchText(fileUrl(optional));
          } catch (error) {
            this.log(`sanctions: ${optional} unavailable from ${source} (${errorMessage(error)}); continuing without it`);
          }
        }
        const fetchedAt = new Date();
        const list = buildList(files, fetchedAt, sdnUrl); // validates before anything is cached

        fs.mkdirSync(this.config.cacheDir, { recursive: true });
        for (const name of FILES) {
          const target = path.join(this.config.cacheDir, name);
          if (files[name] === null) {
            fs.rmSync(target, { force: true });
          } else {
            fs.writeFileSync(`${target}.tmp`, files[name] as string, "latin1");
            fs.renameSync(`${target}.tmp`, target);
          }
        }
        fs.writeFileSync(this.metaPath, JSON.stringify({ fetchedAt: fetchedAt.toISOString(), url: sdnUrl }, null, 2));

        this.list = list;
        this.lastError = null;
        this.log(
          `sanctions: downloaded ${this.config.listName} list from ${sdnUrl}: ${list.entryCount} entries, ${list.names.length} names incl. aliases, ${list.wallets.size} EVM addresses`,
        );
        return;
      } catch (error) {
        failure = error;
        this.log(`sanctions: source ${source} failed (${errorMessage(error)})`);
      }
    }
    throw failure;
  }

  private requireList(): LoadedList {
    if (!this.loaded || !this.list) throw new SanctionsUnavailableError();
    return this.list;
  }

  screenWallet(wallet: Hex): { hit: boolean; listedName: string | null } {
    const listed = this.requireList().wallets.get(wallet.toLowerCase());
    return { hit: listed !== undefined, listedName: listed?.listedName ?? null };
  }

  /**
   * Screens a name and a wallet. Throws SanctionsUnavailableError when no usable list is loaded.
   * A partner onboarded without a wallet is screened by name with `wallet` = the zero address,
   * which is never listed; its wallets are screened one by one as they are registered.
   */
  screen(name: string, wallet: Hex): ScreeningResult {
    const list = this.requireList();
    const threshold = this.config.nameThresholdPercent / 100;
    const query = normaliseName(name);
    const queryKey = [...query].sort().join(" ");

    // Best score per listed person or entity (primary name and aliases compete).
    // Each query word is compared once with every distinct word on the list; names are then scored by lookup.
    const similarities = query.map((word) => Float32Array.from(list.words, (listed) => tokenSimilarity(word, listed)));
    const queryWeights = query.map(weight);

    const best = new Map<number, ScreeningHit>();
    for (const listed of list.names) {
      if (query.length === 0) break;
      const score =
        listed.key === queryKey ? 1 : scoreAgainst(queryWeights, similarities, listed.wordIds, list.wordWeights);
      if (score < threshold) continue;
      const current = best.get(listed.entNum);
      if (!current || score > current.score) {
        best.set(listed.entNum, {
          listedName: listed.display,
          program: listed.program,
          score: Math.round(score * 1000) / 1000,
        });
      }
    }
    const nameHits = [...best.values()].sort((a, b) => b.score - a.score).slice(0, MAX_HITS);
    const walletHit = this.screenWallet(wallet);

    return {
      checkedAt: new Date().toISOString(),
      list: this.config.listName,
      listEntryCount: list.entryCount,
      cryptoAddressCount: list.wallets.size,
      nameChecked: name,
      nameHits,
      walletChecked: wallet,
      walletHit: walletHit.hit,
      walletListedName: walletHit.listedName,
      outcome: nameHits.length > 0 || walletHit.hit ? "hit" : "clear",
    };
  }

  /**
   * A page of the list, for anyone to look through: the list is public, published by the U.S.
   * Treasury. Every word of `q` must appear in the name, an alias or a listed crypto address.
   */
  browse({ q = "", cryptoOnly = false, offset = 0, limit = 40 }: { q?: string; cryptoOnly?: boolean; offset?: number; limit?: number }): SanctionsPage {
    const list = this.requireList();
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const matches = list.browse.filter((e) => (!cryptoOnly || e.wallets.length > 0) && words.every((w) => e.haystack.includes(w)));
    const start = Math.max(0, Math.min(offset, matches.length));
    return {
      list: this.info(),
      query: q,
      cryptoOnly,
      total: matches.length,
      withCrypto: list.withCrypto,
      offset: start,
      entries: matches.slice(start, start + Math.min(Math.max(limit, 1), 100)).map(({ haystack: _haystack, ...entry }) => entry),
    };
  }

  sampleListedWallet(): { address: Hex; listedName: string } {
    const sample = this.requireList().sampleWallet;
    if (!sample) throw new SanctionsUnavailableError();
    return sample;
  }
}
