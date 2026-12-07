/**
 * Token Launch Radar — deterministic valuation and farming playbook model.
 *
 * Valuation model (radar-2):
 *   implied value = TVL
 *                 × peer multiple (the median market-cap/TVL of the snapshot's own
 *                   live-token protocols in the same category, shrunk toward the
 *                   global median and clamped to [multiple_min, multiple_max])
 *                 × growth multiplier (derived from 7-day TVL change, clamped)
 *                 × maturity multiplier (derived from protocol listing age in days)
 *
 * Design invariants:
 *   - Completely self-contained: zero imports, standard ECMAScript only.
 *   - Completely deterministic: no wall-clock time, no randomness, code-unit string sorting.
 *   - Strictly data-driven: no protocol name or slug is ever special-cased anywhere
 *     in valuation, filtering, or farming step generation.
 */

// ---------------------------------------------------------------------------
// Types & Errors
// ---------------------------------------------------------------------------

/** A single protocol record from a sealed DefiLlama snapshot. */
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

/** Sealed point-in-time snapshot of DefiLlama protocols and watchlist slugs. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  watchlist: string[];
  protocols: SnapshotProtocol[];
}

/** Peer market-cap/TVL summary for a single protocol category. */
export interface CategoryStat {
  category: string;
  peers: number;
  median_multiple: number;
  applied_multiple: number;
}

/** Return shape of peerMultiples(snapshot). */
export interface PeerMultiples {
  global_median: number;
  by_category: Map<string, CategoryStat>;
}

/** Detailed breakdown returned by impliedValue(p, asOf, stats). */
export interface ImpliedValue {
  implied: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  age: number | null;
  multiple: number;
}

/** Estimated capital, gas cost, and duration for a protocol farming plan. */
export interface FarmTotals {
  capital_usd: number;
  est_cost_usd: number;
  weeks: number;
}

/** Full ranked board entry for a pre-token or watchlisted protocol. */
export interface BoardRow {
  rank: number;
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
  token_status: 'pre-token';
  tier: 'watchlist' | 'early';
  age_days: number | null;
  implied_value_usd: number;
  peer_multiple: number;
  peer_count: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  farm_steps: string[];
  farm_capital_usd: number;
  farm_est_cost_usd: number;
  farm_weeks: number;
}

/** Summary row for a live-token peer protocol. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Compact ranked board row embedded inside RadarData. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  listed_at: string | null;
  implied_value_usd: number;
  peer_multiple: number;
  peer_count: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  tier: 'watchlist' | 'early';
  farm_steps: string[];
  farm_capital_usd: number;
  farm_est_cost_usd: number;
  farm_weeks: number;
}

/** Top-level payload serialized for the radar dashboard. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: typeof MODEL;
  stats: {
    protocols_scanned: number;
    pre_token_found: number;
    watchlist_size: number;
    board_size: number;
    early_size: number;
    live_size: number;
    global_median_multiple: number;
  };
  category_multiples: CategoryStat[];
  rows: RadarRow[];
  live: LiveRow[];
}

/** Error thrown when snapshot JSON is malformed or violates required shape. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

// ---------------------------------------------------------------------------
// Model Constants & Filter Rules
// ---------------------------------------------------------------------------

/** Identifier for this scoring model revision. */
export const MODEL_VERSION = 'radar-2';

/** Valuation parameters controlling shrinkage, growth, maturity, and clamping. */
export const MODEL = {
  growth_weight: 0.6,
  growth_floor: -50,
  growth_cap: 100,
  maturity_floor: 0.7,
  maturity_range: 0.5,
  maturity_days: 1460,
  unknown_age_days: 365,
  shrink_k: 4,
  multiple_min: 0.05,
  multiple_max: 3,
} as const;

const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);

const VERSIONED_NAME_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_STAKED_RE = /\b(wrapped|staked|staking)\b/i;

const EXCHANGE_PREFIXES: readonly string[] = [
  'Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini',
];

const L2_CHAINS_LOWER: ReadonlySet<string> = new Set([
  'base', 'arbitrum', 'optimism', 'zksync era', 'linea', 'scroll', 'mantle', 'blast', 'mode', 'polygon',
]);

const DEFAULT_GLOBAL_MEDIAN = 0.3;
const MAX_IMPLIED_VALUE = 1e14;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Deterministic Helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Deterministic UTF-16 code-unit comparator (locale-independent). */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Median of a non-empty array of finite numbers; even length averages the two middle values. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Strict UTC YYYY-MM-DD parser that rejects rollover dates like 2025-02-29. */
function parseUtcDateMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function coerceStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function coerceFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function coerceChains(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

// ---------------------------------------------------------------------------
// Snapshot Parsing & Eligibility
// ---------------------------------------------------------------------------

/**
 * Parse and validate a sealed snapshot JSON string.
 * Throws SnapshotError on invalid JSON or bad top-level/protocol shapes.
 * Coerces nullable string fields, nullable finite numeric fields, and chains[].
 */
export function parseSnapshot(text: string): Snapshot {
  if (typeof text !== 'string') {
    throw new SnapshotError('Snapshot input must be a JSON string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new SnapshotError(`Snapshot is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new SnapshotError('Snapshot root must be a JSON object');
  }
  if (typeof parsed.as_of !== 'string' || parseUtcDateMs(parsed.as_of) === null) {
    throw new SnapshotError('Snapshot "as_of" must be a valid YYYY-MM-DD date string');
  }
  if (typeof parsed.source !== 'string') {
    throw new SnapshotError('Snapshot "source" must be a string');
  }
  if (typeof parsed.floor_usd !== 'number' || !Number.isFinite(parsed.floor_usd) || parsed.floor_usd < 0) {
    throw new SnapshotError('Snapshot "floor_usd" must be a non-negative finite number');
  }
  if (!Array.isArray(parsed.watchlist)) {
    throw new SnapshotError('Snapshot "watchlist" must be an array of strings');
  }
  const watchlist: string[] = [];
  for (let i = 0; i < parsed.watchlist.length; i++) {
    const item = parsed.watchlist[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new SnapshotError(`Snapshot watchlist[${i}] must be a non-empty string`);
    }
    watchlist.push(item);
  }
  if (!Array.isArray(parsed.protocols)) {
    throw new SnapshotError('Snapshot "protocols" must be an array');
  }
  const protocols: SnapshotProtocol[] = [];
  for (let i = 0; i < parsed.protocols.length; i++) {
    const raw = parsed.protocols[i];
    if (!isPlainObject(raw)) {
      throw new SnapshotError(`Snapshot protocols[${i}] must be an object`);
    }
    if (typeof raw.slug !== 'string' || raw.slug.trim().length === 0) {
      throw new SnapshotError(`Snapshot protocols[${i}].slug must be a non-empty string`);
    }
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
      throw new SnapshotError(`Snapshot protocols[${i}].name must be a non-empty string`);
    }
    if (typeof raw.tvl_usd !== 'number' || !Number.isFinite(raw.tvl_usd)) {
      throw new SnapshotError(`Snapshot protocols[${i}].tvl_usd must be a finite number`);
    }
    protocols.push({
      slug: raw.slug,
      name: raw.name,
      category: coerceStringOrNull(raw.category),
      chains: coerceChains(raw.chains),
      tvl_usd: raw.tvl_usd,
      change_7d: coerceFiniteNumberOrNull(raw.change_7d),
      mcap_usd: coerceFiniteNumberOrNull(raw.mcap_usd),
      listed_at: coerceStringOrNull(raw.listed_at),
      gecko_id: coerceStringOrNull(raw.gecko_id),
      symbol: coerceStringOrNull(raw.symbol),
    });
  }
  return { as_of: parsed.as_of, source: parsed.source, floor_usd: parsed.floor_usd, watchlist, protocols };
}

/**
 * Compute whole UTC days elapsed from listedAt to asOf, clamped >= 0.
 * Returns null if either date is null or not a valid YYYY-MM-DD calendar date.
 */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  const asOfMs = parseUtcDateMs(asOf);
  const listedMs = parseUtcDateMs(listedAt);
  if (asOfMs === null || listedMs === null) return null;
  const diffDays = Math.floor((asOfMs - listedMs) / MS_PER_DAY);
  return diffDays < 0 ? 0 : diffDays;
}

/** A protocol records no token when mcap_usd, gecko_id, and symbol are all null. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * Determine whether a protocol qualifies for the automatic "early" radar board.
 * Excludes live-token protocols, non-launch categories, versioned sub-deployments,
 * wrapped/staked derivatives, and centralized exchange-prefixed products.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_NAME_RE.test(p.name)) return false;
  if (WRAPPED_STAKED_RE.test(p.name)) return false;
  for (const prefix of EXCHANGE_PREFIXES) {
    if (p.name.startsWith(prefix)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Peer Multiples & Implied Valuation
// ---------------------------------------------------------------------------

/**
 * Compute global and per-category market-cap/TVL multiples from the snapshot's
 * own live-token protocols (excluding CEX and non-positive mcap/TVL entries).
 */
export function peerMultiples(snapshot: Snapshot): PeerMultiples {
  const allRatios: number[] = [];
  const grouped = new Map<string, number[]>();

  for (const p of snapshot.protocols) {
    if (isPreToken(p) || p.category === 'CEX') continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    if (!Number.isFinite(ratio)) continue;

    allRatios.push(ratio);
    const key = p.category ?? 'Uncategorised';
    const list = grouped.get(key);
    if (list) list.push(ratio);
    else grouped.set(key, [ratio]);
  }

  const global_median = allRatios.length === 0 ? DEFAULT_GLOBAL_MEDIAN : median(allRatios);
  const by_category = new Map<string, CategoryStat>();

  for (const category of Array.from(grouped.keys()).sort(compareStrings)) {
    const ratios = grouped.get(category);
    if (!ratios || ratios.length === 0) continue;
    const n = ratios.length;
    const median_multiple = median(ratios);
    const shrunk = (n * median_multiple + MODEL.shrink_k * global_median) / (n + MODEL.shrink_k);
    const applied_multiple = clamp(shrunk, MODEL.multiple_min, MODEL.multiple_max);
    by_category.set(category, { category, peers: n, median_multiple, applied_multiple });
  }

  return { global_median, by_category };
}

/**
 * Score a protocol's implied token valuation from TVL, category peer multiple,
 * 7-day TVL momentum, and protocol maturity.
 */
export function impliedValue(p: SnapshotProtocol, asOf: string, stats: PeerMultiples): ImpliedValue {
  const catStat = stats.by_category.get(p.category ?? 'Uncategorised');
  const multiple = catStat !== undefined
    ? catStat.applied_multiple
    : clamp(stats.global_median, MODEL.multiple_min, MODEL.multiple_max);

  const growthPct = clamp(p.change_7d ?? 0, MODEL.growth_floor, MODEL.growth_cap);
  const growthMult = 1 + (growthPct / 100) * MODEL.growth_weight;

  const age = ageDays(asOf, p.listed_at);
  const boundedAge = Math.min(Math.max(age ?? MODEL.unknown_age_days, 0), MODEL.maturity_days);
  const maturityMult = MODEL.maturity_floor + (boundedAge / MODEL.maturity_days) * MODEL.maturity_range;

  const implied = Math.max(1, Math.round(p.tvl_usd * multiple * growthMult * maturityMult));
  return { implied, growthPct, growthMult, maturityMult, age, multiple };
}

// ---------------------------------------------------------------------------
// Data-Driven Farming Playbook
// ---------------------------------------------------------------------------

interface ChainGasProfile {
  gasWord: string;
  weeklyGasText: string;
  perTxGasUsd: number;
}

type StepSpec = readonly [action: string, cost: string, time: string];

function primaryChain(p: SnapshotProtocol): string {
  const first = p.chains[0];
  return typeof first === 'string' && first.trim().length > 0 ? first : 'its main chain';
}

function chainTier(chain: string): ChainGasProfile {
  const lower = chain.toLowerCase();
  if (lower === 'ethereum') {
    return { gasWord: 'about $12 of gas per transaction on Ethereum mainnet', weeklyGasText: '$12', perTxGasUsd: 12 };
  }
  if (L2_CHAINS_LOWER.has(lower)) {
    return { gasWord: `under $1 of gas per transaction on ${chain}`, weeklyGasText: '$1', perTxGasUsd: 1 };
  }
  if (lower === 'solana') {
    return { gasWord: 'under $0.10 of gas per transaction on Solana', weeklyGasText: '$0.10', perTxGasUsd: 0.1 };
  }
  return { gasWord: `about $1-3 of gas per transaction on ${chain}`, weeklyGasText: '$2', perTxGasUsd: 2 };
}

function capitalForTvl(tvlUsd: number): number {
  if (tvlUsd >= 5e9) return 500;
  if (tvlUsd >= 1e9) return 250;
  if (tvlUsd >= 2.5e8) return 150;
  if (tvlUsd >= 5e7) return 100;
  return 50;
}

function holdDaysForAge(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  if (age < 730) return 35;
  return 30;
}

function hasAny(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

function categoryPlaybook(category: string | null, chain: string, capital: number, gasWord: string): [StepSpec, StepSpec] {
  const cat = (category ?? '').toLowerCase();
  const half = Math.round(capital / 2);
  const borrowCap = Math.round(capital * 0.4);

  if (hasAny(cat, ['lend', 'cdp', 'collateral', 'uncollateralized'])) {
    return [
      [`Supply $${capital} of USDC (or the chain's main stablecoin) as collateral on ${chain}`, `$${capital} supplied as collateral plus ${gasWord}`, '10 minutes'],
      [`Borrow at most 40% of the supplied value (up to $${borrowCap}), then repay and re-supply to build a clean borrow history`, `${gasWord} plus minimal borrow interest`, '15 minutes'],
    ];
  }
  if (hasAny(cat, ['dex', 'swap'])) {
    return [
      [`Swap at least $50 of volume through the main pool on ${chain} in small trades`, `standard pool swap fees plus ${gasWord}`, '10 minutes'],
      [`Provide $${capital} of liquidity to the main pool on ${chain} and keep the LP position open`, `$${capital} deployed as liquidity plus ${gasWord}`, '15 minutes'],
    ];
  }
  if (hasAny(cat, ['derivative', 'perpetual', 'options', 'interest rate'])) {
    return [
      [`Deposit $${capital} of USDC margin into the protocol account on ${chain}`, `$${capital} of margin capital plus ${gasWord}`, '10 minutes'],
      ['Open one small hedged position (long and short legs of similar size) and roll it weekly', `trading fees plus ${gasWord}`, '15 minutes'],
    ];
  }
  if (hasAny(cat, ['yield', 'farm', 'liquidity manager'])) {
    return [
      [`Deposit $${capital} into the highest-TVL vault or pool on ${chain}`, `$${capital} deployed in the vault plus ${gasWord}`, '10 minutes'],
      ['Harvest and re-deposit accrued rewards once a week to compound the position', `${gasWord} per weekly compound`, '10 minutes a week'],
    ];
  }
  if (hasAny(cat, ['curator', 'allocator'])) {
    return [
      [`Deposit $${capital} into a curated vault on ${chain}`, `$${capital} deployed in the first vault plus ${gasWord}`, '10 minutes'],
      [`Split a second $${half} deposit into a second vault of the same curator after two weeks`, `$${half} additional vault capital plus ${gasWord}`, '10 minutes'],
    ];
  }
  if (hasAny(cat, ['restak', 'staking'])) {
    return [
      [`Stake $${capital} of the chain's staking asset through the protocol on ${chain}`, `$${capital} staked plus ${gasWord}`, '10 minutes'],
      ['Restake or delegate the receipt token into one of the protocol markets and keep both receipts', gasWord, '10 minutes'],
    ];
  }
  if (hasAny(cat, ['rwa'])) {
    return [
      [`Mint $${capital} of the protocol's yield-bearing asset on ${chain}`, `$${capital} deployed to mint plus ${gasWord}`, '15 minutes'],
      ['Hold the minted asset and claim or redistribute yield on the protocol schedule', `${gasWord} per claim`, '10 minutes per claim'],
    ];
  }
  if (hasAny(cat, ['basis'])) {
    return [
      [`Deposit $${capital} of USDC into the basis vault on ${chain}`, `$${capital} deployed in the basis vault plus ${gasWord}`, '10 minutes'],
      [`Add a smaller second deposit of $${half} after two weeks if funding stays positive`, `$${half} additional deposit plus ${gasWord}`, '10 minutes'],
    ];
  }
  if (hasAny(cat, ['stable', 'algo'])) {
    return [
      [`Mint or deposit $${capital} of the protocol's stable asset on ${chain}`, `$${capital} deployed plus ${gasWord}`, '10 minutes'],
      [`Provide the stable asset to one of the protocol's own pools on ${chain}`, gasWord, '10 minutes'],
    ];
  }
  if (hasAny(cat, ['bridge', 'cross chain'])) {
    return [
      [`Bridge $${capital} of USDC to ${chain} through the protocol`, `bridge fee plus ${gasWord}`, '15 minutes'],
      [`Bridge a smaller $${half} amount back and forth once a month, using the funds in the destination app between trips`, `bridge fee plus ${gasWord} per trip`, '20 minutes a month'],
    ];
  }
  if (hasAny(cat, ['launchpad'])) {
    return [
      [`Register and verify the wallet in the launchpad on ${chain}`, `${gasWord} if verification is on-chain`, '15 minutes'],
      [`Take part in one qualifying sale or staking round with at most $${capital}`, `up to $${capital} committed plus ${gasWord}`, '15 minutes'],
    ];
  }
  if (hasAny(cat, ['prediction'])) {
    return [
      [`Fund the account on ${chain} with $${capital} of USDC`, `$${capital} deposited plus ${gasWord}`, '10 minutes'],
      ['Place small positions in at least three markets over the hold period', `market spread plus ${gasWord}`, '15 minutes a week'],
    ];
  }
  if (hasAny(cat, ['chain'])) {
    return [
      [`Bridge $${capital} of assets onto ${chain} and make the wallet's first transactions`, `bridge fee plus ${gasWord}`, '15 minutes'],
      ['Use two of the chain native apps weekly (a swap and a lend) so the wallet builds organic history', `${gasWord} per transaction`, '15 minutes a week'],
    ];
  }
  return [
    [`Deposit $${capital} of USDC into the protocol's main product on ${chain}`, `$${capital} deployed plus ${gasWord}`, '10 minutes'],
    [`Repeat a smaller qualifying action of $${half} after two weeks to show sustained usage`, `$${half} additional activity plus ${gasWord}`, '10 minutes'],
  ];
}

function formatStep([rawAction, rawCost, rawTime]: StepSpec): string {
  const action = rawAction.trim().replace(/\.+$/, '');
  const cost = rawCost.trim().replace(/\.+$/, '');
  const time = rawTime.trim().replace(/\.+$/, '');
  let step = `${action}. Cost: ${cost}. Time: ${time}.`;
  while (step.length < 60) {
    step += ' Keep the wallet funded for gas.';
  }
  if (step.length > 600) {
    step = `${step.slice(0, 596)}...`;
  }
  return step;
}

/**
 * Generate a six-step farming playbook strictly from protocol category, primary chain,
 * TVL tier, and protocol age. Never special-cases a protocol name or slug.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = primaryChain(p);
  const tier = chainTier(chain);
  const capital = capitalForTvl(p.tvl_usd);
  const holdDays = holdDaysForAge(age);

  const step1: StepSpec = [
    `Set up a fresh wallet and fund it on ${chain} with $${capital} plus a gas buffer`,
    `$${capital} of capital plus ${tier.gasWord}`,
    '10 minutes',
  ];
  const [step2, step3] = categoryPlaybook(p.category, chain, capital, tier.gasWord);
  const step4: StepSpec = [
    `Run a weekly qualifying action on ${chain} to keep an active cadence across the entire hold`,
    `about ${tier.weeklyGasText} a week in gas`,
    `10 minutes a week for ${holdDays} days`,
  ];
  const step5: StepSpec = [
    `Hold the position for at least ${holdDays} days without withdrawing below the qualifying balance`,
    `the $${capital} stays deployed (opportunity cost only)`,
    `${holdDays} days`,
  ];
  const step6: StepSpec = [
    "Check the protocol's own points or rewards page weekly, claim only from links the protocol itself publishes, and keep a farm log (wallet, dates, tx hashes)",
    'nothing to check, never pay a third party to claim',
    '5 minutes a week',
  ];

  return [step1, step2, step3, step4, step5, step6].map(formatStep);
}

/**
 * Summarize capital requirement, estimated gas spend, and duration in weeks
 * for the protocol's farming plan.
 */
export function farmTotals(p: SnapshotProtocol, age: number | null): FarmTotals {
  const tier = chainTier(primaryChain(p));
  const capital_usd = capitalForTvl(p.tvl_usd);
  const weeks = Math.ceil(holdDaysForAge(age) / 7);
  const setupGas = tier.perTxGasUsd * 2;
  const est_cost_usd = Math.max(1, Math.round(setupGas + tier.perTxGasUsd * weeks));
  return { capital_usd, est_cost_usd, weeks };
}

// ---------------------------------------------------------------------------
// Board, Live Peers, Radar Assembly & Validation
// ---------------------------------------------------------------------------

function buildBoardWithMultiples(snapshot: Snapshot, stats: PeerMultiples): BoardRow[] {
  const watchlistSet = new Set(snapshot.watchlist);
  const chosenSlugs = new Set<string>();
  const chosen: Array<{ protocol: SnapshotProtocol; tier: 'watchlist' | 'early' }> = [];

  for (const p of snapshot.protocols) {
    if (watchlistSet.has(p.slug) && !chosenSlugs.has(p.slug)) {
      chosenSlugs.add(p.slug);
      chosen.push({ protocol: p, tier: 'watchlist' });
    }
  }
  for (const p of snapshot.protocols) {
    if (!chosenSlugs.has(p.slug) && isRankable(p)) {
      chosenSlugs.add(p.slug);
      chosen.push({ protocol: p, tier: 'early' });
    }
  }

  const rows: BoardRow[] = chosen.map(({ protocol: p, tier }) => {
    const val = impliedValue(p, snapshot.as_of, stats);
    const peerCount = stats.by_category.get(p.category ?? 'Uncategorised')?.peers ?? 0;
    const steps = farmSteps(p, val.age);
    const totals = farmTotals(p, val.age);
    return {
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: [...p.chains],
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token',
      tier,
      age_days: val.age,
      implied_value_usd: val.implied,
      peer_multiple: val.multiple,
      peer_count: peerCount,
      growth_multiplier: val.growthMult,
      maturity_multiplier: val.maturityMult,
      farm_steps: steps,
      farm_capital_usd: totals.capital_usd,
      farm_est_cost_usd: totals.est_cost_usd,
      farm_weeks: totals.weeks,
    };
  });

  rows.sort((a, b) => (
    b.implied_value_usd !== a.implied_value_usd
      ? b.implied_value_usd - a.implied_value_usd
      : compareStrings(a.slug, b.slug)
  ));
  for (let i = 0; i < rows.length; i++) rows[i].rank = i + 1;
  return rows;
}

/**
 * Build the ranked radar board: all present watchlist slugs (tier 'watchlist')
 * plus all remaining rankable pre-token protocols (tier 'early'), sorted by
 * implied value descending with slug ascending as tie-breaker.
 */
export function buildBoard(snapshot: Snapshot): BoardRow[] {
  return buildBoardWithMultiples(snapshot, peerMultiples(snapshot));
}

/**
 * Select the top 24 non-pre-token, non-CEX peer protocols ordered by
 * market cap descending, then TVL descending, then slug ascending.
 */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  const peers = snapshot.protocols.filter((p) => !isPreToken(p) && p.category !== 'CEX');
  peers.sort((a, b) => {
    const mcapA = a.mcap_usd ?? -Infinity;
    const mcapB = b.mcap_usd ?? -Infinity;
    if (mcapB !== mcapA) return mcapB - mcapA;
    if (b.tvl_usd !== a.tvl_usd) return b.tvl_usd - a.tvl_usd;
    return compareStrings(a.slug, b.slug);
  });
  return peers.slice(0, 24).map((p) => ({
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: [...p.chains],
    tvl_usd: p.tvl_usd,
    mcap_usd: p.mcap_usd,
    change_7d: p.change_7d,
  }));
}

/**
 * Compute both the full ranked board and the compact RadarData payload
 * for the dashboard from a sealed snapshot.
 */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const multiples = peerMultiples(snapshot);
  const board = buildBoardWithMultiples(snapshot, multiples);
  const live = liveRows(snapshot);

  const preTokenFound = snapshot.protocols.filter(isPreToken).length;
  const watchlistSize = board.filter((r) => r.tier === 'watchlist').length;
  const earlySize = board.length - watchlistSize;

  const category_multiples = Array.from(multiples.by_category.values())
    .filter((stat) => stat.peers >= 1)
    .sort((a, b) => (b.peers !== a.peers ? b.peers - a.peers : compareStrings(a.category, b.category)))
    .slice(0, 18);

  const rows: RadarRow[] = board.map((row) => ({
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: [...row.chains],
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    age_days: row.age_days,
    listed_at: row.listed_at,
    implied_value_usd: row.implied_value_usd,
    peer_multiple: row.peer_multiple,
    peer_count: row.peer_count,
    growth_multiplier: row.growth_multiplier,
    maturity_multiplier: row.maturity_multiplier,
    tier: row.tier,
    farm_steps: [...row.farm_steps],
    farm_capital_usd: row.farm_capital_usd,
    farm_est_cost_usd: row.farm_est_cost_usd,
    farm_weeks: row.farm_weeks,
  }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: MODEL,
    stats: {
      protocols_scanned: snapshot.protocols.length,
      pre_token_found: preTokenFound,
      watchlist_size: watchlistSize,
      board_size: board.length,
      early_size: earlySize,
      live_size: live.length,
      global_median_multiple: multiples.global_median,
    },
    category_multiples,
    rows,
    live,
  };

  return { board, radar };
}

/**
 * Validate a built board against its snapshot invariants.
 * Returns the first detected problem description, or null if valid.
 */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const boardSlugs = new Set(board.map((r) => r.slug));
  for (const slug of snapshot.watchlist) {
    if (!boardSlugs.has(slug)) return `Watchlist protocol missing from board: ${slug}`;
  }

  for (let i = 0; i < board.length; i++) {
    const row = board[i];
    if (row.rank !== i + 1) {
      return `Row at index ${i} (${row.slug}) has rank ${row.rank}, expected ${i + 1}`;
    }
  }

  for (let i = 0; i < board.length; i++) {
    const row = board[i];
    if (
      typeof row.implied_value_usd !== 'number' ||
      !Number.isSafeInteger(row.implied_value_usd) ||
      row.implied_value_usd <= 0 ||
      row.implied_value_usd > MAX_IMPLIED_VALUE
    ) {
      return `Row ${row.slug} has invalid implied_value_usd: ${String(row.implied_value_usd)}`;
    }
    if (i > 0 && row.implied_value_usd > board[i - 1].implied_value_usd) {
      return `Implied value increases at rank ${row.rank} (${row.slug}: ${row.implied_value_usd} > ${board[i - 1].implied_value_usd})`;
    }
  }

  if (board.length >= 2 && board.every((r) => r.implied_value_usd === board[0].implied_value_usd)) {
    return `All ${board.length} board rows have identical implied_value_usd (${board[0].implied_value_usd})`;
  }

  for (const row of board) {
    if (!Array.isArray(row.farm_steps) || row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      const count = Array.isArray(row.farm_steps) ? row.farm_steps.length : 0;
      return `Row ${row.slug} has ${count} farm steps, expected 3..12`;
    }
    for (let j = 0; j < row.farm_steps.length; j++) {
      const step = row.farm_steps[j];
      if (typeof step !== 'string') return `Row ${row.slug} farm step ${j + 1} is not a string`;
      const len = step.trim().length;
      if (len < 20 || len > 600) {
        return `Row ${row.slug} farm step ${j + 1} has length ${len}, expected 20..600`;
      }
    }
  }

  return null;
}

/** Serialize RadarData as an inline script assignment for the static dashboard. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
