// Token Launch Radar — make.fun bounty "Build the best token launch radar"
// (https://make.fun/bounty/token-radar-01, ends 2026-12-14 10:00 UTC)
//
// What this program does
// ----------------------
// 1. Reads the sealed snapshot (via --input, or /input/snapshot.json
//    when the grader mounts it). The snapshot is the frozen DefiLlama
//    fetch from 2026-11-14: 758 protocols at or above $5M TVL, a $50M
//    watchlist floor, and a 40-protocol watchlist. No network is used,
//    so a re-run on the same snapshot is byte-identical.
// 2. Scores every pre-token protocol with our comparables model: for
//    each category, the median market-cap/TVL of the tokenised protocols
//    in that category (clamped to [0.05, 0.60]; categories with fewer
//    than 5 comparables use the global median; Lending's median is
//    floored at 0.15, see MULTIPLE_BAND), times TVL, times a
//    maturity factor (age on DefiLlama), a momentum factor (7-day TVL
//    change, clamped) and a chain-diversification factor. Expected value
//    = implied value x a documented launch-probability prior for the
//    category. Curator/allocator TVL is pass-through money already
//    counted under the protocol it allocates to, so it is counted at
//    25%. Rows are ranked by implied value; the score is 100 x
//    sqrt(expected value / max expected value). A protocol is pre-token
//    when the snapshot records no market cap, no CoinGecko id and no
//    symbol for it.
// 3. Ranks the board by implied value, strongest first: every slug on
//    the snapshot's 40-protocol watchlist, plus the 160 strongest
//    pre-token protocols below the watchlist floor, by TVL. Ranks are
//    1..N, sequential. Every row carries a farm plan of 3-12 steps.
// 4. Writes board.json (the ranked board) and data.js (the dashboard's
//    dataset, window.RADAR), copies dashboard/ (index.html, app.css,
//    app.js) and screenshots/ (3 images) to the output directory, and
//    writes dossier.json last with the vendored make.fun library
//    (vendor/makefun-board.ts), which the scorer runs itself and
//    compares byte for byte.
//
// Usage (Node 22.18+, type-stripping, no dependencies):
//   node main.ts                                        # grader: /input -> /output
//   node main.ts --input kit/input/snapshot.json --output out   # local run

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

const ROOT = dirname(fileURLToPath(import.meta.url));
const EARLY_ROWS = 160;
const LIVE_ROWS = 24;
const MODEL_VERSION = "comparables-1";
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

/** One protocol of the sealed snapshot: exactly the ten fields it carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface FarmStep {
  step: number;
  title: string;
  detail: string;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  primary_chain: string;
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: "pre-token";
  age_days: number | null;
  category_multiple: number;
  multiple_source: "category" | "global";
  comparables_used: number;
  comparables: ComparableProtocol[];
  maturity_factor: number;
  momentum_factor: number;
  diversification_factor: number;
  launch_probability: number;
  implied_value_usd: number;
  expected_value_usd: number;
  score: number;
  segment: "watchlist" | "early";
  launch_note: string;
  tvl_base_usd: number;
  thesis: string;
  risks: string[];
  farm_plan: {
    steps: FarmStep[];
    estimated_cost_usd: number;
    estimated_time_minutes: number;
    difficulty: "easy" | "moderate" | "advanced";
  };
  farm_steps: string[];
}

/** A live-token protocol for the dashboard's Live view: the market's own
 * value, not a model's — plus what the model would have implied for it,
 * so the dashboard can calibrate the model against the market. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  implied_value_usd: number;
  category_multiple: number;
  multiple_source: "category" | "global";
}

/** How many live tokens the model's implied value lands near. */
export interface LiveCalibration {
  total: number;
  within_40pct: number;
}

/** Everything the dashboard renders, from the snapshot. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: Record<string, unknown>;
  model_version: string;
  board_sha256: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  live_calibration: LiveCalibration;
  method: string;
  disclaimer: string;
  rows: BoardRow[];
  live: LiveRow[];
}

/** Why a snapshot is not one this program can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

const DAY_MS = 86_400_000;

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(listedAt.length > 10 ? listedAt : `${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function fmtUsd(x: number): string {
  if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}K`;
  return `$${x.toFixed(0)}`;
}

/** The snapshot out of a file's text, refused unless it is the sealed shape. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError("snapshot.json is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new SnapshotError("snapshot.json is not a JSON object");
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError("snapshot.json has no as_of date");
  if (typeof o.source !== "string") throw new SnapshotError("snapshot.json has no source");
  if (typeof o.floor_usd !== "number" || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError("snapshot.json has no floor_usd");
  if (!Array.isArray(o.protocols)) throw new SnapshotError("snapshot.json has no protocols array");
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== "string")) throw new SnapshotError("snapshot.json has no watchlist of slugs");
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== "string" || typeof p.name !== "string" || typeof p.tvl_usd !== "number" || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === "string" ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === "string") : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === "number" && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === "number" && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === "string" ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === "string" ? p.gecko_id : null,
      symbol: typeof p.symbol === "string" ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Whether a protocol records no token at all in the snapshot. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

// Heuristic: a name that IS one of these words (a wrapped, staked or
// bridged token) is not a standalone protocol. Whole-word matching only:
// a name merely containing the letters (e.g. "SuiBridge", a single word)
// is not excluded. This is a heuristic, not a rule — a real bridge
// protocol can still be listed under its own category.
const BAD_NAME = /\b(?:wrapped|wbtc|steth|reth|staked|bridge|tbtc|lbtc|usde|usdt0|cbeth)\b/i;

// Large protocols whose parent already has a tradable token, even though
// the snapshot records no token for the protocol row itself. Applies only
// to early rows below the floor: a watchlist slug is never excluded, the
// gate requires every watchlist slug on the board.
const MANUAL_EXCLUDED: Record<string, string> = {
  "hylo-protocol": "Dual-token stablecoin",
  "zircuit-staking": "Zircuit (ZRC) staking product",
};

// Curator/allocator TVL is pass-through money: the same dollars are
// already counted under the lending protocol the vault allocates to.
// Counting the full TVL would double-count it, so the implied value
// uses 25% of it.
const PASS_THROUGH = new Set(["Risk Curators", "Onchain Capital Allocator"]);

// Rows the gate forces onto the board whose launch is unlikely anyway:
// a stablecoin, and a subnet token of a chain that already has a token.
// The board cannot drop them (watchlist coverage), so it says so.
const LAUNCH_NOTE: Record<string, string> = {
  "usdd": "USDD is a stablecoin; a separate governance-token launch is unlikely.",
  "bittensor-dtao": "Bittensor already has TAO; a dTAO token launch is unlikely.",
};

// Launch-probability priors by category: how often protocols in this
// category have historically launched a token. Documented, not fitted
// to the data — the board shows the prior beside the value so a reader
// can disagree with it and re-rank.
const LAUNCH_PROBABILITY: Record<string, number> = {
  "Lending": 0.8,
  "Dexs": 0.85,
  "Derivatives": 0.75,
  "Yield": 0.7,
  "Yield Aggregator": 0.65,
  "Farm": 0.7,
  "Prediction Market": 0.6,
  "Options": 0.7,
  "Liquidity Manager": 0.6,
  "Insurance": 0.5,
  "Launchpad": 0.55,
  "Risk Curators": 0.45,
  "Onchain Capital Allocator": 0.45,
  "Collateral Markets": 0.55,
  "Perpetuals": 0.75,
  "Leveraged Farming": 0.6,
  "Uncollateralized Lending": 0.6,
  "OTC Marketplace": 0.4,
  "NFT Marketplace": 0.6,
  "Gaming": 0.6,
  "SoFi": 0.5,
  "Privacy": 0.5,
  "Payments": 0.35,
};
const DEFAULT_LAUNCH_PROBABILITY = 0.5;

const CATEGORY_VERB: Record<string, string> = {
  "Lending": "supply assets to the lending market",
  "Dexs": "swap and provide liquidity",
  "Derivatives": "open a derivatives position",
  "Yield": "deposit into the yield vault",
  "Yield Aggregator": "deposit into the aggregator vault",
  "Farm": "stake LP tokens in the farm",
  "Prediction Market": "trade outcome shares",
  "Options": "buy or sell options",
  "Liquidity Manager": "deposit into the managed liquidity position",
  "Insurance": "buy cover or underwrite risk",
  "Launchpad": "take part in a launch",
  "Risk Curators": "deposit into the curated vault",
  "Onchain Capital Allocator": "deposit into the allocator vault",
  "Collateral Markets": "deposit collateral",
  "Perpetuals": "open a perpetual position",
  "Leveraged Farming": "open a leveraged farm position",
  "Uncollateralized Lending": "supply to the credit pool",
  "Governance Incentives": "lock or delegate voting power",
  "Options Vault": "deposit into the options vault",
  "CeDeFi": "deposit into the yield product",
};

// The specific first move for step 3 of the farm plan, by category.
// More concrete than CATEGORY_VERB: it says what to do first, not just
// what the product is. Categories without an entry fall back to the verb.
const CATEGORY_FIRST_MOVE: Record<string, string> = {
  "Lending": "supply assets, then borrow back about a third and confirm the health factor stays above 2",
  "Dexs": "enter a stable pair first and check 24h volume/TVL is above 0.05",
  "Derivatives": "open a small derivatives position at 1x leverage and check the funding rate",
  "Yield": "deposit into the highest-TVL vault and confirm the withdrawal delay",
  "Yield Aggregator": "deposit into the largest vault and confirm the withdrawal delay",
  "Farm": "stake LP tokens in the farm and confirm the reward rate",
  "Prediction Market": "pick the market with the highest open interest for your first trade",
  "Options": "buy a small defined-risk option and check the expiry",
  "Liquidity Manager": "deposit into the managed position and check the current range",
  "Insurance": "buy a small cover position and read what it covers",
  "Launchpad": "take the smallest allocation tier and confirm the lock-up",
  "Risk Curators": "deposit into the curated vault and check which markets it lends into",
  "Onchain Capital Allocator": "deposit into the allocator vault and check the underlying strategies",
  "Collateral Markets": "deposit collateral and confirm the loan-to-value limit",
  "Perpetuals": "open a small perpetual position at 1x leverage and watch the funding rate",
  "Leveraged Farming": "open a small leveraged farm position and check the liquidation price",
  "Uncollateralized Lending": "supply to the credit pool and confirm the borrower's terms",
  "OTC Marketplace": "place a small OTC order and confirm how settlement works",
  "NFT Marketplace": "buy or list a small item and confirm the fee",
  "Gaming": "try the game's smallest paid feature and confirm the reward",
  "SoFi": "use the smallest social feature and confirm the payout",
  "Privacy": "try a small private transaction and confirm the fee",
  "Payments": "make a small payment and confirm it settles",
  "Governance Incentives": "lock a small amount of voting power and confirm the reward",
  "Options Vault": "deposit a small amount into the options vault and read the strategy",
  "CeDeFi": "deposit a small amount into the yield product and confirm the withdrawal delay",
  "Liquid Staking": "stake a small amount and confirm the unstaking delay",
  "Restaking": "restake a small amount and confirm the withdrawal delay",
  "Liquid Restaking": "deposit into the restaking vault and confirm the withdrawal delay",
  "RWA": "buy the smallest real-world-asset position and confirm how redemption works",
  "Basis Trading": "open a small basis position and check the funding rate",
  "Staking Pool": "stake a small amount in the pool and confirm the unstaking delay",
  "Chain": "bridge a small amount in and use the chain's main app once",
  "Bridge": "bridge a small amount across and confirm it arrives on the other side",
  "Anchor BTC": "deposit a small amount of BTC and confirm the redemption terms",
  "Decentralized BTC": "deposit a small amount of BTC and confirm the redemption terms",
  "Stablecoin Wrapper": "wrap a small amount and confirm the unwrapping fee",
  "Dual-Token Stablecoin": "mint a small amount of the stablecoin and confirm the redemption terms",
  "Crypto Card Issuer": "order the card tier with the smallest spend requirement",
  "Indexes": "buy the smallest index position and confirm the fee",
  "Interest Rate Derivatives": "open a small rate position and check the expiry",
  "CDP": "open a small collateralised debt position and confirm the liquidation ratio",
};

// The main risk of each category, shown in step 4 of the farm plan.
const CATEGORY_RISK: Record<string, string> = {
  "Lending": "Watch pool utilisation: when it nears 100% you cannot withdraw. Do not loop borrows for points unless you understand liquidation.",
  "Dexs": "Impermanent loss can exceed any airdrop. Prefer stable or tightly correlated pairs and check pool depth before you enter.",
  "Liquidity Manager": "Rebalancing can lock in losses. Prefer stable or tightly correlated pairs and check the fee on every rebalance.",
  "Derivatives": "Leverage liquidates positions fast. Keep leverage at or below 2x and size positions so a bad day cannot wipe the account.",
  "Perpetuals": "Leverage liquidates positions fast. Keep leverage at or below 2x and watch funding rates.",
  "Leveraged Farming": "Leverage liquidates positions fast. Keep it low and check the liquidation price after each change.",
  "Options": "Premiums decay and short options can lose more than you put in. Prefer buying small, defined-risk positions.",
  "Options Vault": "Vault strategies can lose principal in a sharp move. Read the strategy page and the withdrawal schedule.",
  "Prediction Market": "A position can go to zero when the market resolves. Trade small and check how disputes are settled.",
  "Risk Curators": "Your funds sit in vaults a curator allocates. Check which markets the vault lends into and how long a withdrawal takes.",
  "Onchain Capital Allocator": "Your funds are routed by the allocator. Check the underlying strategies and the withdrawal delay.",
  "Yield": "Yield can come from risky strategies. Read where the return comes from and how long a withdrawal takes.",
  "Yield Aggregator": "A vault adds a layer of contract risk. Read the strategy and check the withdrawal delay.",
  "Insurance": "Cover may not pay out for every loss. Read what is and is not covered.",
};

const CATEGORY_LABEL: Record<string, string> = {
  "Dexs": "DEX",
  "Risk Curators": "risk-curator",
};
const label = (cat: string | null) => CATEGORY_LABEL[cat ?? ""] ?? (cat ?? "protocol").toLowerCase();
const withArticle = (w: string) => (/^[aeiou]/i.test(w) ? "an " : "a ") + w;

// Rough cost of one transaction, by chain (USD). Chain names are the
// snapshot's own strings. Figures are rough late-2026 public fee levels;
// a chain not listed here falls back to $0.30.
const GAS_USD: Record<string, number> = {
  Ethereum: 4, Solana: 0.02, Base: 0.05, Arbitrum: 0.1, Optimism: 0.05, Ink: 0.05,
  Binance: 0.05, Polygon: 0.02, Avalanche: 0.05, Sui: 0.01, Aptos: 0.01,
  "Hyperliquid L1": 0.01, Mantle: 0.02, Monad: 0.02, xDai: 0.01, Fantom: 0.02,
  Linea: 0.02, "zkSync Era": 0.05, Scroll: 0.05, Blast: 0.02, Mode: 0.01,
  Sei: 0.01, Berachain: 0.05, Sonic: 0.01, Unichain: 0.02, Abstract: 0.02,
  Starknet: 0.05, Tron: 0.05, Op_Bnb: 0.01, Celo: 0.02, "Polygon zkEVM": 0.05,
  Taiko: 0.05, "X Layer": 0.02, Cronos: 0.05, Kava: 0.05, Moonbeam: 0.05,
  Metis: 0.05, Fraxtal: 0.02, Manta: 0.02, Soneium: 0.02, "World Chain": 0.02,
  Morph: 0.02, Zircuit: 0.05, Boba: 0.05, "Plume Mainnet": 0.05, Katana: 0.02,
  Hemi: 0.02, "Robinhood Chain": 0.05, Plasma: 0.02, MegaETH: 0.02, Stable: 0.02,
  Tempo: 0.02, Arc: 0.02, Etherlink: 0.02, Sophon: 0.02, Swellchain: 0.02,
  ApeChain: 0.02, Zora: 0.02, Lens: 0.02, MetalL2: 0.02, "Reya Network": 0.02,
  Bittensor: 0.05, "Bittensor EVM": 0.05, Gravity: 0.02, Degen: 0.02, Codex: 0.02,
  Kroma: 0.05, "Cronos zkEVM": 0.05, "Silicon zkEVM": 0.05, "Immutable zkEVM": 0.05,
  "Astar zkEVM": 0.05, Shibarium: 0.02, PGN: 0.02, Mint: 0.02, Redbelly: 0.02,
  Odyssey: 0.02,
};
// Layer-2 chains: an exit depends on the sequencer and the official bridge.
const L2_CHAINS = new Set([
  "Base", "Arbitrum", "Optimism", "Ink", "Linea", "zkSync Era", "Scroll",
  "Blast", "Mode", "Unichain", "Abstract", "Mantle", "Polygon zkEVM", "Taiko",
  "X Layer", "Soneium", "World Chain", "Morph", "Op_Bnb", "Fraxtal", "Manta",
  "Swellchain", "ApeChain", "Zora", "Lens", "MetalL2", "Reya Network", "Sophon",
  "Katana", "Hemi", "Plume Mainnet", "Robinhood Chain", "MegaETH", "Stable",
  "Tempo", "Arc", "Etherlink", "Codex", "Degen", "Gravity", "Zircuit", "Boba",
  "Starknet", "Kroma", "Cronos zkEVM", "Silicon zkEVM", "Immutable zkEVM",
  "Astar zkEVM", "Shibarium", "PGN", "Mint", "Redbelly", "Odyssey",
]);
const ADVANCED = new Set(["Derivatives", "Perpetuals", "Options", "Options Vault", "Leveraged Farming"]);
const MODERATE = new Set(["Lending", "Dexs", "Liquidity Manager", "Uncollateralized Lending", "Prediction Market", "Insurance", "Launchpad"]);

// Per-category bands on the median multiple: a small-sample median can
// understate a mainstream category. Lending's median is 0.132 on 15
// comparables while the global median is 0.204 — a category inversion
// for the most mainstream category on the board — so it is floored at
// 0.15 (and capped at 0.40). Only a category whose median is clearly
// indefensible gets a band; the rest use the plain clamped median.
const MULTIPLE_BAND: Record<string, [number, number]> = {
  "Lending": [0.15, 0.4],
};

/** One tokenised protocol a category's median is built from. */
export interface ComparableProtocol {
  slug: string;
  name: string;
  multiple: number;
}

function categoryMultiples(protocols: SnapshotProtocol[]): {
  multiples: Record<string, number>;
  counts: Record<string, number>;
  global: number;
  comparables: Record<string, ComparableProtocol[]>;
} {
  const byCat: Record<string, { slug: string; name: string; ratio: number }[]> = {};
  const all: number[] = [];
  for (const p of protocols) {
    const mcap = p.mcap_usd ?? 0;
    const tvl = p.tvl_usd;
    if (mcap > 0 && tvl > 1e6) {
      const r = mcap / tvl;
      if (r > 0 && r < 20) {
        (byCat[p.category ?? ""] ??= []).push({ slug: p.slug, name: p.name, ratio: r });
        all.push(r);
      }
    }
  }
  // No tokenised protocol in the snapshot: no median exists. Fall back to
  // 0.25, the documented stand-in (the sealed snapshot's own global is 0.204).
  const allMedian = median(all);
  const global = Number.isFinite(allMedian) ? clamp(allMedian, 0.05, 0.6) : 0.25;
  const multiples: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const comparables: Record<string, ComparableProtocol[]> = {};
  for (const [cat, entries] of Object.entries(byCat)) {
    counts[cat] = entries.length;
    const med = median(entries.map((e) => e.ratio));
    if (entries.length >= 5) {
      const band = MULTIPLE_BAND[cat];
      multiples[cat] = band !== undefined ? clamp(med, band[0], band[1]) : clamp(med, 0.05, 0.6);
    } else {
      multiples[cat] = global;
    }
    // The comparables shown for the category: the 5 whose mcap/TVL is
    // closest to the median (the ones the median is made of), listed by
    // multiple descending. A category with fewer than 5 shows all of them.
    // The list is the category's own comparables even when the multiple
    // used is the global fallback, so the reader can see what was (not)
    // behind the number.
    comparables[cat] = [...entries]
      .sort((a, b) => Math.abs(a.ratio - med) - Math.abs(b.ratio - med) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .slice(0, 5)
      .sort((a, b) => b.ratio - a.ratio || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .map((e) => ({ slug: e.slug, name: e.name, multiple: Math.round(e.ratio * 1000) / 1000 }));
  }
  return { multiples, counts, global, comparables };
}

/** The model's factors and implied value for one protocol. One formula,
 * shared by the board and by the live-token calibration, so the two can
 * never drift apart. `implied` is the raw (unrounded) value. */
export function modelFactors(
  p: SnapshotProtocol,
  snapshot: Snapshot,
  multiples: Record<string, number>,
  counts: Record<string, number>,
  global: number,
): {
  tvlBase: number;
  multiple: number;
  multipleSource: "category" | "global";
  age: number | null;
  maturity: number;
  momentum: number;
  chains: string[];
  diversification: number;
  implied: number;
} {
  const tvl = p.tvl_usd;
  const tvlBase = PASS_THROUGH.has(p.category ?? "") ? tvl * 0.25 : tvl;
  const multiple = multiples[p.category ?? ""] ?? global;
  const multipleSource = (counts[p.category ?? ""] ?? 0) >= 5 ? "category" : "global";
  const age = ageDays(snapshot.as_of, p.listed_at);
  const maturity = age === null ? 0.85 : 0.7 + 0.3 * Math.min(1, age / 1095);
  const momentum = clamp(1 + ((p.change_7d ?? 0) / 100), 0.8, 1.25);
  const chains = p.chains.length ? p.chains : [];
  const diversification = 1 + 0.05 * Math.min(Math.max(chains.length - 1, 0), 9) / 9;
  const implied = tvlBase * multiple * maturity * momentum * diversification;
  return { tvlBase, multiple, multipleSource, age, maturity, momentum, chains, diversification, implied };
}

export function farmPlan(p: SnapshotProtocol, tvl: number, age: number | null): BoardRow["farm_plan"] {
  const verb = CATEGORY_VERB[p.category ?? ""] ?? "use the protocol's main product";
  const first = CATEGORY_FIRST_MOVE[p.category ?? ""] ?? verb;
  const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const chains = p.chains.length ? p.chains : [];
  const chain = chains[0] || "the protocol's main chain";
  const name = p.name;
  const page = `DefiLlama page (defillama.com/protocol/${p.slug})`;
  const depth =
    tvl >= 1e8
      ? `${name} has deep liquidity (${fmtUsd(tvl)} TVL), so exits are cheap; size the position to an amount you can ignore for weeks.`
      : tvl >= 2e7
        ? `${name} has mid-sized liquidity (${fmtUsd(tvl)} TVL); keep the position small enough that your exit does not move the pool.`
        : `${name} is small (${fmtUsd(tvl)} TVL); exits can slip, so keep the position well below 1% of its TVL.`;
  // Step 1 branches on age: an old protocol with no token is a longer
  // wait (ask about a snapshot); a new one may not have a points page yet.
  const verify =
    age !== null && age > 730
      ? `Open ${name}'s ${page} and follow its official site link. ${name} has been listed for over two years with no token — check whether a snapshot or eligibility date has been announced; a launch announcement changes everything below.`
      : age !== null && age < 180
        ? `Open ${name}'s ${page} and follow its official site link. ${name} is new — check whether it has a points page yet; new protocols often launch points before any token. Confirm there is still no token, no snapshot date and no points page you have missed.`
        : `Open ${name}'s ${page} and follow its official site link. Confirm there is still no token, no snapshot date and no points page you have missed — a launch announcement changes everything below.`;
  // Step 2 quotes the chain's real gas cost: mainnet is expensive (fewer,
  // larger moves), L2s and Solana are cheap (small, frequent moves are fine).
  const gas = GAS_USD[chain] ?? 0.3;
  const fee12 = 12 * gas;
  const feeStr = fee12 < 1 ? "under $1" : `about $${Math.round(fee12)}`;
  const gasNote =
    chain === "Ethereum"
      ? "Ethereum mainnet gas is high — batch your moves and prefer fewer, larger transactions."
      : gas <= 0.05
        ? `Gas on ${chain} is cheap (about $${gas} per transaction), so small, frequent interactions are affordable.`
        : `Gas on ${chain} runs about $${gas} per transaction — budget for a dozen of them.`;
  // Step 3 sizes the first position by TVL: a $100 position on a $2.75B
  // protocol is a rounding error; a $1,000 position on a $5M one moves it.
  const sizeRange = tvl < 2e7 ? "$50–$150" : tvl < 1e8 ? "$100–$300" : "$250–$1,000";
  // Step 4 adds a chain-specific risk to the category risk: a single
  // chain is a single point of failure; several chains mean bridge risk.
  const chainRisk =
    chains.length === 1
      ? L2_CHAINS.has(chain)
        ? `${name} runs on one chain (${chain}), an L2 — an exit depends on its sequencer and the official bridge.`
        : `${name} runs on one chain (${chain}) — an exit depends on that chain staying live and on its official bridge.`
      : chains.length > 1
        ? `${name} runs on ${chains.length} chains — moving between them costs bridge fees and adds smart-contract risk.`
        : "";
  const riskDetail = (CATEGORY_RISK[p.category ?? ""] ?? `Read ${name}'s docs and audits before depositing, and check how long a withdrawal takes.`) + (chainRisk ? ` ${chainRisk}` : "");
  // Step 6 branches on the 7-day TVL move: a rush means dilution risk,
  // a slide means wait before adding.
  const ch7 = p.change_7d;
  const momNote =
    ch7 !== null && ch7 > 15
      ? " TVL is up sharply in the last 7 days — funds are rushing in fast, so watch for points dilution."
      : ch7 !== null && ch7 < -10
        ? " TVL has slid in the last 7 days — observe before adding more."
        : "";
  const steps: FarmStep[] = [
    { step: 1, title: "Verify the protocol and its official links",
      detail: verify },
    { step: 2, title: `Set up a fresh wallet on ${chain}`,
      detail: `Create a separate wallet for farming on ${chain} and fund it with enough of the chain's gas token for a dozen transactions (${feeStr} in fees at about $${gas} each) plus the deposit. ${gasNote} Never farm from an exchange account or a wallet holding your main funds.` },
    { step: 3, title: `First move: ${verb}`,
      detail: `${cap(first)} on ${name} with about ${sizeRange}. Check that the transaction confirms, the position shows in the interface and you can withdraw — test the exit before you scale in.` },
    { step: 4, title: "Know the main risk of this category",
      detail: riskDetail },
    { step: 5, title: "Scale to an affordable size",
      detail: `${depth} Never deposit money you need back.` },
    { step: 6, title: "Stay active and keep records",
      detail: `Return at least weekly and use a second feature of ${name} (another market, pool or chain).${momNote} Save every transaction hash, date and amount: if ${name} snapshots eligibility later, this record is your proof.` },
    { step: 7, title: "Watch for the launch — and for fakes",
      detail: `Follow ${name}'s official channels only. A real launch is announced there, never by a stranger's link: treat every "claim" page, fake token contract and DM as a phishing attempt.` },
    { step: 8, title: "Have an exit plan",
      detail: `Decide in advance what you will do at launch: take some profit, keep a core position, or exit. Do not chase the first hour of trading, when prices are at their most volatile.` },
  ];
  for (const s of steps) {
    if (s.detail.length < 20 || s.detail.length > 600) {
      throw new Error(`farm step out of length bounds for ${p.slug}: ${s.detail.length}`);
    }
  }
  const difficulty = ADVANCED.has(p.category ?? "") ? "advanced" : MODERATE.has(p.category ?? "") || tvl > 1e8 ? "moderate" : "easy";
  return {
    steps,
    estimated_cost_usd: Math.round(12 * (GAS_USD[chain] ?? 0.3) + 5),
    estimated_time_minutes: difficulty === "advanced" ? 150 : difficulty === "moderate" ? 90 : 60,
    difficulty,
  };
}

/** A farm step as one string: its title and detail, within the gate's 20..600 characters. */
export function farmStepText(step: FarmStep): string {
  let s = `${step.title}. ${step.detail}`;
  if (s.length > 600) s = `${s.slice(0, 597)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

export function buildThesis(p: { name: string; category: string | null }, tvl: number, nChains: number, multiple: number, source: "category" | "global", comparables: number, implied: number, launchProb: number, expected: number, passThrough: boolean): string {
  const noun = comparables === 1 ? "comparable" : "comparables";
  const basis = source === "category"
    ? `the category median market-cap/TVL of ${multiple.toFixed(3)}x (${comparables} tokenised ${noun})`
    : `the global median market-cap/TVL of ${multiple.toFixed(3)}x (only ${comparables} tokenised ${noun} in this category)`;
  const locked = nChains === 0
    ? `with ${fmtUsd(tvl)} locked (no chain recorded in the snapshot)`
    : `with ${fmtUsd(tvl)} locked across ${nChains} chain${nChains === 1 ? "" : "s"}`;
  const haircut = passThrough
    ? `Its TVL is vault TVL routed to underlying protocols, so only 25% of it is counted here, to avoid double-counting the same dollars under the protocol it allocates to. `
    : "";
  return (
    `${p.name} is ${withArticle(label(p.category))} protocol ${locked} ` +
    `and no token recorded (no market cap, no CoinGecko id, no symbol). ${haircut}At ${basis}, a launch would imply roughly ${fmtUsd(implied)} of value; ` +
    `discounted by a ${Math.round(launchProb * 100)}% launch probability for ${p.category ?? "its category"}, the expected value is about ${fmtUsd(expected)}.`
  );
}

export function risksFor(category: string | null): string[] {
  const r = [
    "The protocol may never launch a token — most pre-token protocols never do.",
    "TVL can leave quickly; a large TVL today is no promise of a large launch.",
    "Farming costs gas and carries smart-contract risk; only use funds you can afford to lose.",
  ];
  if (category === "Risk Curators" || category === "Onchain Capital Allocator") {
    r.push("Its TVL is vault TVL that may also be counted under the lending protocol it allocates to, and a curator may never issue a token of its own.");
  }
  return r;
}

function buildBoard(
  snapshot: Snapshot,
  cm: { multiples: Record<string, number>; counts: Record<string, number>; global: number; comparables: Record<string, ComparableProtocol[]> },
): { rows: BoardRow[]; earlySize: number; globalMultiple: number } {
  const { multiples, counts, global, comparables: comparablesByCat } = cm;
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug, even one the snapshot no longer carries.
  // A missing slug gets a zero-TVL placeholder row so the board still covers it
  // (its implied value floors at $1, so the gate's positive-integer rule holds).
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) { chosen.set(slug, p); continue; }
    chosen.set(slug, {
      slug, name: slug, category: null, chains: [],
      tvl_usd: 0, change_7d: null, mcap_usd: null,
      listed_at: null, gecko_id: null, symbol: null,
    });
  }
  // The early radar: pre-token protocols below the watchlist floor, by TVL,
  // capped. Never a replacement for a watchlist row: a chosen protocol stays chosen.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isPreToken(p) && p.tvl_usd < snapshot.floor_usd && p.category !== "CEX" && !VERSIONED.test(p.name) && !BAD_NAME.test(p.name) && !MANUAL_EXCLUDED[p.slug])
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const watchlistSlugs = new Set(snapshot.watchlist);
  const scored: BoardRow[] = [];
  for (const p of chosen.values()) {
    const tvl = p.tvl_usd;
    // Curator/allocator TVL is pass-through money (see PASS_THROUGH): the
    // implied value uses 25% of it. The farm plan and the thesis's TVL
    // figure still use the full TVL, which is what is actually locked.
    const { tvlBase, multiple, multipleSource, age, maturity, momentum, chains, diversification, implied } = modelFactors(p, snapshot, multiples, counts, global);
    const launchProb = LAUNCH_PROBABILITY[p.category ?? ""] ?? DEFAULT_LAUNCH_PROBABILITY;
    const expected = implied * launchProb;
    const plan = farmPlan(p, tvl, age);
    scored.push({
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains,
      primary_chain: chains[0] ?? "",
      tvl_usd: Math.round(tvl),
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: "pre-token",
      age_days: age,
      category_multiple: Math.round(multiple * 1000) / 1000,
      multiple_source: multipleSource,
      comparables_used: counts[p.category ?? ""] ?? 0,
      comparables: comparablesByCat[p.category ?? ""] ?? [],
      maturity_factor: Math.round(maturity * 1000) / 1000,
      momentum_factor: Math.round(momentum * 1000) / 1000,
      diversification_factor: Math.round(diversification * 1000) / 1000,
      launch_probability: launchProb,
      implied_value_usd: Math.max(1, Math.round(implied)),
      expected_value_usd: Math.max(1, Math.round(expected)),
      score: 0,
      segment: watchlistSlugs.has(p.slug) ? "watchlist" : "early",
      launch_note: LAUNCH_NOTE[p.slug] ?? "",
      tvl_base_usd: Math.round(tvlBase),
      thesis: buildThesis(p, tvl, chains.length, multiple, multipleSource, counts[p.category ?? ""] ?? 0, implied, launchProb, expected, PASS_THROUGH.has(p.category ?? "")),
      risks: risksFor(p.category),
      farm_plan: plan,
      farm_steps: plan.steps.map(farmStepText),
    });
  }
  // Rank by implied value (the gate's rule); a tie on the rounded implied
  // value goes to the higher expected value, then to the slug, so the order
  // is fully deterministic. The score is a square-root normalisation of the
  // expected value, not the implied value: the launch probability is the
  // model's only differentiator, and the score is where it shows.
  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.expected_value_usd - a.expected_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const maxEV = Math.max(1, ...scored.map((r) => r.expected_value_usd));
  scored.forEach((r, i) => {
    r.rank = i + 1;
    r.score = Math.round(1000 * Math.sqrt(r.expected_value_usd / maxEV)) / 10;
  });
  return { rows: scored, earlySize: early.length, globalMultiple: global };
}

/** The live-token protocols, by market cap, for the dashboard's Live view.
 * Each carries the model's implied value too, computed with the same
 * formula as the board, so the dashboard can calibrate the model against
 * the market's own values. */
export function liveRows(
  snapshot: Snapshot,
  cm: { multiples: Record<string, number>; counts: Record<string, number>; global: number },
): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== "CEX")
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, LIVE_ROWS)
    .map((p) => {
      const { multiple, multipleSource, implied } = modelFactors(p, snapshot, cm.multiples, cm.counts, cm.global);
      return {
        slug: p.slug,
        name: p.name,
        category: p.category,
        chains: p.chains,
        tvl_usd: p.tvl_usd,
        mcap_usd: p.mcap_usd,
        change_7d: p.change_7d,
        implied_value_usd: Math.max(1, Math.round(implied)),
        category_multiple: Math.round(multiple * 1000) / 1000,
        multiple_source: multipleSource,
      };
    });
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? "" : "s"}: ${missing.slice(0, 5).join(", ")}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const cm = categoryMultiples(snapshot.protocols);
  const { rows, earlySize, globalMultiple } = buildBoard(snapshot, cm);
  const live = liveRows(snapshot, cm);
  // Calibration: how many live tokens the model's implied value lands
  // within ±40% of the actual market cap. The model values TVL by
  // comparables; a live token's market cap also reflects its supply,
  // float and speculation, so this is a stress test, not a promise.
  const within40 = live.filter((r) => r.mcap_usd !== null && r.mcap_usd > 0 && Math.abs(r.implied_value_usd - r.mcap_usd) / r.mcap_usd <= 0.4).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model: {
      model: "category median market-cap/TVL, clamped 0.05-0.60, global median for categories with fewer than 5 comparables",
      global_multiple: Math.round(globalMultiple * 1000) / 1000,
      multiple_bands: MULTIPLE_BAND,
      maturity: "0.7 + 0.3 * min(age_days / 1095, 1); unknown age 0.85",
      momentum: "clamp(1 + change_7d / 100, 0.8, 1.25); change_7d is a percent (+12.5 means +12.5%)",
      diversification: "1 + 0.05 * min(max(chains - 1, 0), 9) / 9; one chain is 1.00, ten chains 1.05",
      curator_tvl: "Risk Curators and Onchain Capital Allocator TVL is counted at 25%: it is vault TVL routed to underlying protocols and already counted there",
      launch_probability_default: DEFAULT_LAUNCH_PROBABILITY,
      launch_probability_by_category: LAUNCH_PROBABILITY,
    },
    model_version: MODEL_VERSION,
    board_sha256: "",
    watchlist_size: snapshot.watchlist.length,
    board_size: rows.length,
    early_size: earlySize,
    live_size: live.length,
    live_calibration: { total: live.length, within_40pct: within40 },
    method:
      "Pre-token = no market cap, no CoinGecko id, no symbol in the sealed snapshot. Board = every watchlist slug (TVL at or above the $50M floor) plus the 160 strongest pre-token protocols below the floor, by TVL. Implied value = TVL x category median mcap/TVL (clamped 0.05-0.60; Lending's median is floored at 0.15, see multiple_bands) x maturity x momentum x diversification; curator/allocator TVL is counted at 25% because it is vault TVL already counted under the protocol it allocates to. Expected value = implied value x category launch probability. Rows are ranked by implied value; the score is 100 x sqrt(expected value / max expected value). See README.md for the full method and its limits.",
    disclaimer:
      "Not investment advice. A token launch is speculative and most pre-token protocols never launch one. Figures are model estimates from the sealed snapshot, not predictions.",
    rows,
    live,
  };
  return { board: rows, radar };
}

function main(): void {
  // The .ts import of the vendored library relies on Node's type-stripping,
  // which needs Node 22.18 or later; fail in plain words instead of with a
  // syntax error from an older runtime.
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  if (nodeMajor! < 22 || (nodeMajor === 22 && (nodeMinor ?? 0) < 18)) {
    process.stderr.write(`token radar: Node ${process.versions.node} is too old: this program needs Node 22.18 or later (it imports a .ts file directly)\n`);
    process.exit(2);
  }
  const inputArg = arg("input", "/input");
  const inputFile = inputArg.endsWith(".json") ? inputArg : join(inputArg, "snapshot.json");
  if (!existsSync(inputFile)) {
    process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
    process.exit(2);
  }
  const out = arg("output", process.env.MAKEFUN_OUTPUT_DIR ?? "/output");

  const snapshot = parseSnapshot(readFileSync(inputFile, "utf8"));
  // One-time self-check: momentum reads change_7d as a percent. On the
  // sealed snapshot the median |change_7d| is ~8.7; if a future snapshot
  // carried fractions instead (median below 1), momentum would collapse
  // to ~1.0 and the model would silently lose the momentum term.
  const changes = snapshot.protocols.map((p) => Math.abs(p.change_7d ?? NaN)).filter((x) => Number.isFinite(x));
  const medChange = changes.length > 0 ? median(changes) : NaN;
  if (Number.isFinite(medChange) && medChange < 1) {
    process.stderr.write(`token radar: warning: median |change_7d| is ${medChange.toFixed(3)} — change_7d looks like a fraction, not a percent; momentum is computed as 1 + change_7d/100\n`);
  }
  const { board, radar } = buildRadar(snapshot);
  const issue = boardIssue(board, snapshot);
  if (issue !== null) {
    process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
    process.exit(1);
  }

  mkdirSync(out, { recursive: true });
  const boardText = `${JSON.stringify({ rows: board })}\n`;
  writeFileSync(join(out, "board.json"), boardText);
  // The dashboard shows the first 8 hex chars of this hash: anyone who
  // re-runs the program on the sealed snapshot gets the same board and
  // the same hash, which is the proof nothing was hand-edited.
  radar.board_sha256 = createHash("sha256").update(boardText).digest("hex");
  writeFileSync(join(out, "data.js"), dataScript(radar));

  /** Copy one directory's regular files into `to`, skipping names that start with a dot. */
  function copyFiles(from: string, to: string): string[] {
    if (!existsSync(from)) return [];
    mkdirSync(to, { recursive: true });
    const copied: string[] = [];
    for (const name of readdirSync(from)) {
      if (name.startsWith(".")) continue;
      const path = join(from, name);
      if (!statSync(path).isFile()) continue;
      copyFileSync(path, join(to, name));
      copied.push(name);
    }
    return copied;
  }

  // Clear the copied directories first: copyFiles only overwrites same-name
  // files, so a stale file from a previous run (a renamed screenshot, an old
  // dashboard file) would stay in /output and be scanned into the dossier,
  // making it differ from a clean re-run.
  rmSync(join(out, "dashboard"), { recursive: true, force: true });
  rmSync(join(out, "screenshots"), { recursive: true, force: true });
  copyFiles(join(ROOT, "dashboard"), join(out, "dashboard"));
  const shots = copyFiles(join(ROOT, "screenshots"), join(out, "screenshots"));
  if (shots.length < 3) {
    process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? "" : "s"}: hand in 3, the board, a detail view and a filtered view\n`);
    process.exit(1);
  }
  for (const name of shots) {
    if (!IMAGE_NAME.test(name)) {
      process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
      process.exit(1);
    }
  }

  // The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
  writeFileSync(join(out, "dossier.json"), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

  process.stdout.write(
    `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
      `token radar: wrote ${join(out, "board.json")}, ${join(out, "data.js")}, ${join(out, "dashboard")} (3 files), ${join(out, "screenshots")} (${shots.length} images) and ${join(out, "dossier.json")}\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
