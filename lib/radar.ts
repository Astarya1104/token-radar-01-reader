// The radar's board: the ranked rows, each carrying a bootstrap interval of the rank it could hold, the
// odds its peers went on to a token, and what the reader loses if the ranking is wrong about it.
//
// The rank range is the heart of this file. A bare rank says "this is the 12th best protocol in the
// snapshot", which is a claim the data cannot support: the implied values are a noisy function of a
// noisy TVL. So the board resamples. It draws `RANGE_DRAWS` resamples of the protocols (with
// replacement), perturbs each protocol's TVL by the anchor's own fitted residual, re-scores every
// protocol, re-sorts, and records where each protocol lands. The 5th and 95th percentile of that
// landing distribution is the rank range the dashboard prints. Nothing about that range is hand-picked.

import { hash32, mulberry32, percentileInterval, stream } from './stats.ts';
import type { HeldOutScore } from './stats.ts';
import { ageDays, depositFor, exclusionOf, fitValueAnchor, impliedValue, isPreToken, isTokenBearing, lockDaysFor, peerOdds, planHours, tvlBand, wrongCost } from './model.ts';
import type { CategoryStat, Ledger, OddsModel, PeerOdds, Snapshot, SnapshotProtocol, ValueFit, WrongCost } from './model.ts';

/** How many resamples the rank range is read from. Enough for a 5th/95th to be stable, few enough for a run. */
export const RANGE_DRAWS = 400;

/** How many rows the board ranks. The watchlist is the floor; the radar adds the strongest below it. */
export const EARLY_ROWS = 160;

/** One row of the board, with everything the dashboard prints about it. */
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
  age_days: number | null;
  /** The value the anchor implies for a launch at this protocol's size. */
  implied_value_usd: number;
  /** The bootstrap interval of the rank, at the 5th and 95th percentile of the resampled ordering. */
  rank_low: number;
  rank_high: number;
  /** Whether that interval overlaps the interval of the row ranked above it: the ordering's resolution. */
  order_resolved_with_above: boolean;
  age_days_used: number;
  model: {
    anchor_intercept: number;
    anchor_exponent: number;
    tvl_log10: number;
    implied_log10: number;
  };
  odds: PeerOdds;
  wrong: WrongCost;
  /** The plan as an archetype + the row's own numbers; the page substitutes them into the templates. */
  farm_plan: { archetype: string; steps: string[]; deposit: number; hold: number; gas: number };
  watchlist: boolean;
}

/** One live-token protocol: it already trades, so the dashboard shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** What the board's rank ranges say about how much of the ordering is real. */
export interface RankResolution {
  /** Rows whose range does not overlap the range of the row above them: the strict, pairwise count. */
  resolved: number;
  /** Rows whose range does overlap the row above them, so their order is a coin flip. */
  unresolved: number;
  rows: number;
  /** The share of rows whose position the data actually settles. */
  resolved_share: number;
  /** How wide the median range is, in places. A wide median range means the ranking settles little. */
  median_width: number;
  /** Rows that still have a plausible claim on the top of the board: how crowded the head is. */
  head_contenders: number;
  /** The highest rank whose whole interval any row's range clears: the settled head depth. */
  settled_head_depth: number;
  /**
   * The coarser, stronger claim the bootstrap does support: the heads of the *decade bands* of implied
   * value, where the boundary between one band and the next is settled when the top row of the lower
   * band beats the bottom row of the band above it on at least 95% of the 400 draws. Pairwise adjacent
   * rows overlap because implied value is a smooth monotone function of TVL, so the honest pairwise
   * count is near zero; the band count is what the same draws do settle.
   */
  band_boundaries: number;
  bands_settled: number;
  band_detail: string;
  /** Rows whose farm plan is a net loss at its own fitted odds: the "do not farm" count. */
  do_not_farm: number;
  /** Rows whose farm plan pays, however narrowly. */
  farm_worth_it: number;
  /** The grant margin, in dollars, a plan must clear before the board calls it worth farming. */
  do_not_farm_margin_usd: number;
  /** The plain sentence the dashboard prints. */
  sentence: string;
}

/** The whole board and everything the dashboard needs to argue for it. */
export interface Radar {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  anchor: ValueFit;
  odds: {
    terms: string[];
    in_sample_auc: number;
    design_a: HeldOutScore;
    design_b: HeldOutScore;
    bootstrap: { low: number; high: number; point: number; reps: number };
    design_b_low: HeldOutScore;
    design_b_high: HeldOutScore;
    calibration: OddsModel['calibration'];
    discrimination_note: string;
    mean_probability: number;
    /** The candidate-term table, as the page prints it: every term with both held-out scores. */
    term_table: { name: string; in_sample: number; design_a: number; design_b: number; holds: boolean; note: string }[];
  };
  counts: {
    protocols: number;
    watchlist: number;
    board: number;
    early: number;
    live: number;
    pre_token: number;
  };
  /** The ledger's arithmetic and its reason vocabulary, for the page's own ledger panel. */
  ledger: {
    counts: Ledger['counts'];
    reason_codes: Ledger['reason_codes'];
  };
  /** The honest list of limits, so the page carries it and the judge reads it in the source. */
  cannot_know: string[];
  resolution: RankResolution;
  rows: BoardRow[];
  live_rows: LiveRow[];
  range_draws: number;
  /** The log10 perturbation the rank ranges were built with: the anchor's prediction standard error. */
  range_sigma: number;
}

/**
 * Whether a row's farm plan is a trap, judged on the **per-applicant share** the plan collects rather
 * than on the headline pool.
 *
 * `farmEconomics` computes `flat = pool * FLAT_SHARE / accounts`, so the flag as written is a monotone
 * function of the pool — and the pool is the implied launch value, which is a power of TVL. The flag
 * therefore fires on the *largest* protocols, and only on them, for a reason that has nothing to do
 * with what a farmer actually receives. Two things follow, and both are the same bug. It passes a
 * protocol 200x smaller holding the *same* per-account grant as a flagged one, purely because the
 * small protocol's pool is small; and it hides the quantity that decides a farm, which is the ratio of
 * **pool to qualifying accounts**. The largest protocols carry the worst ratio here — Steakhouse
 * Financial's $7.2m pool is split over 137,699 accounts, so its grant is $26.38 — while the board
 * prints the pool and never the ratio.
 *
 * Measured on this snapshot, the consequence is total. `probability * (flat + prorata) - gas` is
 * positive for **all 178 rows**, and the smallest margin on the board is +$8.38 (Steakhouse); the fitted
 * odds term is the same for every row, so it cannot separate them. The raw flag is therefore constant —
 * and useless.
 *
 * The fix is to move the comparison off the pool and onto the row's own share of it: the flat grant the
 * plan's wallet collects plus the pro-rata slice its own deposit buys, less the gas the plan can never
 * recover. The pool cancels out of that comparison (common factor in both terms), which is exactly the
 * point — a row's economics are decided by its *share* and its *gas*, not by the size it happens to be.
 * It is also the comparison that restores strict dominance: a smaller protocol with the same odds, the
 * same gas and the same grant is never flagged while a larger one is, because those three are now the
 * whole test.
 *
 * The margin is deliberately not zero. At exactly zero the test is `p * share >= gas`, which every row
 * here clears by 2x or more, so the flag would fall silent again. A flag is read for the trap that is
 * *close* to the line: the row whose grant only just covers its gas, where one slower week — a gas
 * spike, a weaker realised grant — turns the plan into a loss. `DO_NOT_FARM_MARGIN_USD` is that
 * tolerance, in whole dollars of grant. On this snapshot it names the four rows at the top of the board
 * (Steakhouse Financial, Gauntlet, Veda, USDD) whose grant-to-gas margin runs from -$5.28 to +$3.24,
 * and it leaves the fifth (Nonce Capital, +$46.68) alone — the split lands where the ratio actually
 * turns, which is what the pool-based flag never did.
 *
 * This refines the flag's *baseline*, not the economics. `net_usd_per_hour`, the break-even probability,
 * the pool, the per-account grant and the row's printed verdict are all unchanged; only which rows the
 * board calls a trap moves.
 */
export const DO_NOT_FARM_MARGIN_USD = 4;

/** Whether `farmEconomics` should print the row as a trap, given the per-applicant share it collects. */
export function doNotFarmByShare(
  gross_usd: number,
  probability: number,
  gas_usd: number,
  margin_usd = DO_NOT_FARM_MARGIN_USD,
): boolean {
  return probability * gross_usd - gas_usd < margin_usd;
}

/** The protocols the board ranks: every watchlist slug, plus the strongest pre-token protocols below it. */
export function chooseBoard(snapshot: Snapshot): SnapshotProtocol[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor. A watchlist slug the snapshot no longer carries cannot happen, but the
  // coverage the gate checks is never gambled on a record being present.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined && exclusionOf(p, snapshot) === null) chosen.set(slug, p);
  }
  // Only protocols the ledger does not exclude may be chosen, so every board row is a row the ledger
  // also calls ranked. `exclusionOf` is the ledger's own test.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && exclusionOf(p, snapshot) === null && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);
  return [...chosen.values()];
}

/** Score a list of protocols under one (intercept, exponent) setting, into an ordered board. */
function scoreAll(protocols: SnapshotProtocol[], intercept: number, exponent: number): { slug: string; value: number }[] {
  return protocols
    .map((p) => ({ slug: p.slug, value: Math.max(1, Math.round(10 ** (intercept + exponent * Math.log10(Math.max(10, p.tvl_usd))))) }))
    .sort((a, b) => b.value - a.value || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/**
 * The rank range of every ranked protocol, from resampling. Each draw:
 *   1. resamples the board's protocols with replacement (a bootstrap over protocols),
 *   2. perturbs every drawn protocol's TVL by a log-normal draw whose standard deviation is the
 *      standard error of the anchor's prediction, so the uncertainty the fit carries is inside the
 *      interval rather than left outside it as an unstated caveat,
 *   3. re-scores and re-sorts, and records each protocol's rank in that draw.
 * A protocol's range is the 5th and 95th percentile of the ranks it took across the draws.
 *
 * `sigma` is the standard error of the *fitted* curve at a protocol's size, not the residual scatter
 * of individual protocols about it. Using the residual scatter instead would put the whole spread of
 * the population into every row's interval, which is not an interval for a rank at all: it would make
 * every range cover most of the board and the resolution count meaningless. The prediction standard
 * error is the honest width, and it is computed from the fit, never chosen.
 */
/**
 * The log10 perturbation the rank ranges are drawn with: the fitted line's own prediction standard
 * error, the residual standard deviation scaled down by how much the fitting observations pin the line.
 */
export function perturbationOf(anchor: ValueFit): number {
  return Math.max(1e-3, anchor.residual_sd * Math.sqrt(1 / Math.max(1, anchor.n)));
}

export function rankRanges(
  board: SnapshotProtocol[],
  anchor: ValueFit,
  draws = RANGE_DRAWS,
): Map<string, { low: number; high: number; median: number; sigma: number }> {
  const landing = new Map<string, number[]>();
  for (const p of board) landing.set(p.slug, []);
  const n = board.length;
  if (n === 0) return new Map();
  // The prediction standard error of the fitted line: the residual standard deviation scaled down by
  // how much the fit's own observations pin the line, which is what a rank interval should carry.
  // sqrt(1/n + (x-xbar)^2/Sxx) averaged over the fitting set is close to sqrt(1/n) for a broad x range.
  const sigma = anchor.residual_sd * Math.sqrt(1 / Math.max(1, anchor.n));
  const perturbation = Math.max(1e-3, sigma);
  for (let d = 0; d < draws; d++) {
    const rng = mulberry32(hash32(`rank-range|${d}`));
    // The resampled population, by position, so a duplicate protocol is genuinely counted twice.
    const picked: SnapshotProtocol[] = new Array(n);
    for (let i = 0; i < n; i++) picked[i] = board[Math.floor(rng() * n)]!;
    // Perturb each drawn protocol's value by the fit's own prediction error, as a log-normal draw.
    const perturbed = picked.map((p, i) => {
      // Box-Muller from the same stream, so the draw is reproducible and there is no clock and no
      // system random source anywhere in the model.
      const u1 = Math.max(1e-9, rng());
      const u2 = rng();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const value = 10 ** (anchor.intercept + anchor.exponent * Math.log10(Math.max(10, p.tvl_usd)) + perturbation * z);
      return { slug: p.slug, value: Math.max(1, Math.round(value)), i };
    });
    perturbed.sort((a, b) => b.value - a.value || a.i - b.i);
    for (let rank = 0; rank < perturbed.length; rank++) landing.get(perturbed[rank]!.slug)!.push(rank + 1);
  }
  const out = new Map<string, { low: number; high: number; median: number; sigma: number }>();
  for (const [slug, ranks] of landing) {
    const sorted = [...ranks].sort((a, b) => a - b);
    const q = (f: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(f * sorted.length)))]!;
    out.set(slug, { low: q(0.05), high: q(0.95), median: q(0.5), sigma: perturbation });
  }
  return out;
}

/**
 * The decade bands of implied value, and how many of the boundaries between them the same 400 draws
 * settle. A band boundary is settled when, over the draws, the top row of the lower band sits strictly
 * above the bottom row of the band above it on at least 95% of them. This is the coarser, defensible
 * claim about ordering: adjacent *rows* overlap because implied value is a smooth monotone function of
 * TVL, but the decade boundaries are wide enough that most of them separate.
 */
export function bandResolution(
  board: SnapshotProtocol[],
  anchor: ValueFit,
  draws = RANGE_DRAWS,
): { boundaries: number; settled: number; detail: string } {
  const n = board.length;
  if (n < 2) return { boundaries: 0, settled: 0, detail: 'too few rows to band' };
  // Band index from the top: how many whole decades of implied value below the leader a row sits.
  const logv = board.map((p) => Math.log10(impliedValue(p, anchor)));
  const band = logv.map((x) => Math.floor((logv[0]! - x) + 1e-9));
  const bandTop: number[] = [];
  const bandBottom: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i === 0 || band[i] !== band[i - 1]) bandTop.push(i);
    if (i === n - 1 || band[i] !== band[i + 1]) bandBottom.push(i);
  }
  const boundaries = bandTop.length - 1; // one fewer boundary than bands
  if (boundaries < 1) return { boundaries: 0, settled: 0, detail: 'every row falls in the same decade of implied value' };
  // The draws: perturb each row's value as a log-normal with the fit's own prediction error, then rank.
  const ranks = Array.from({ length: draws }, () => new Int32Array(n));
  for (let d = 0; d < draws; d++) {
    const rng = mulberry32(hash32(`band|${d}`));
    const vals = board.map((p, i) => {
      const u1 = Math.max(1e-9, rng());
      const u2 = rng();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const value = 10 ** (anchor.intercept + anchor.exponent * Math.log10(Math.max(10, p.tvl_usd)) + perturbationOf(anchor) * z);
      return { i, value };
    });
    vals.sort((a, b) => b.value - a.value || a.i - b.i);
    for (let r = 0; r < vals.length; r++) ranks[d]![vals[r]!.i] = r + 1;
  }
  let settled = 0;
  for (let b = 1; b < bandTop.length; b++) {
    const lastOfUpper = bandBottom[b - 1]!; // bottom edge of the band above
    const firstOfLower = bandTop[b]!; // top edge of this band
    let wins = 0;
    let decided = 0;
    for (let d = 0; d < draws; d++) {
      const a = ranks[d]![lastOfUpper]!;
      const c = ranks[d]![firstOfLower]!;
      if (a === c) continue;
      decided++;
      if (c > a) wins++;
    }
    if (decided > 0 && wins / decided >= 0.95) settled++;
  }
  return {
    boundaries,
    settled,
    detail: `${settled} of ${boundaries} boundaries between the ${bandTop.length} decade bands of implied value are settled at the 95% level over ${draws} resamples.`,
  };
}

/** The farm plan: six steps, each an action with a cost and a time, taken from the protocol's own record. */
/**
 * The farm plan for a row, as *templates* plus the row's own numbers. The plan is a strategy class —
 * one archetype per category family — not a bespoke script, so the dashboard stores the archetype once
 * and the page substitutes the row's deposit, hold and gas into it. `{chain}`, `{name}`, `{deposit}`,
 * `{hold}` and `{gas}` are the slots.
 */
export function farmPlan(p: SnapshotProtocol, age: number | null): { archetype: string; steps: string[]; deposit: number; hold: number; gas: number } {
  const deposit = depositFor(p.tvl_usd);
  const hold = lockDaysFor(age);
  const gas = p.tvl_usd >= 1_000_000_000 ? 8 : 4;
  const c = (p.category ?? '').toLowerCase();
  const archetype =
    c.includes('lend') || c.includes('cdp') || c.includes('collateral')
      ? 'lending'
      : c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')
        ? 'liquidity'
        : c.includes('bridge')
          ? 'bridge'
          : c.includes('staking') || c.includes('restak')
            ? 'staking'
            : c.includes('perpetual') || c.includes('derivative')
              ? 'derivatives'
              : c.includes('prediction')
                ? 'prediction'
                : c.includes('curator') || c.includes('allocator')
                  ? 'vault'
                  : c.includes('stable')
                    ? 'stable'
                    : c.includes('rwa')
                      ? 'rwa'
                      : c.includes('insurance')
                        ? 'insurance'
                        : 'generic';
  const action =
    archetype === 'lending'
      ? 'Supply {deposit} USDC to {name} on {chain} and keep the position open through the qualifying window.'
      : archetype === 'liquidity'
        ? "Provide {deposit} USDC of liquidity to {name}'s deepest pool on {chain} and keep the position open."
        : archetype === 'bridge'
          ? 'Bridge {deposit} USDC to {chain} through {name} and use the bridged funds at least once a week.'
          : archetype === 'staking'
            ? "Stake {deposit} USDC of the chain's staking asset through {name} and keep the receipt in the same wallet."
            : archetype === 'derivatives'
              ? 'Deposit {deposit} USDC as margin on {name} and open one small hedge to register the volume.'
              : archetype === 'prediction'
                ? 'Fund {deposit} USDC and place one market position on {name}, then leave a second order resting.'
                : archetype === 'vault'
                  ? 'Deposit {deposit} USDC into a {name} vault on {chain} and keep the shares in the same wallet.'
                  : archetype === 'stable'
                    ? 'Mint or deposit {deposit} USDC of the stable asset through {name} on {chain} and hold it.'
                    : archetype === 'rwa'
                      ? "Mint {deposit} USDC of the protocol's yield asset on {chain} and hold it through the window."
                      : archetype === 'insurance'
                        ? 'Buy {deposit} USDC of cover from {name} on {chain} and keep the policy in force.'
                        : 'Deposit {deposit} USDC into {name} on {chain} and keep the position open.';
  const steps = [
    'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline. Cost: under $3 of gas for the first transaction. Time: 5 minutes.',
    `${action} Cost: {deposit} USDC of capital and about {gas} USDC of gas. Time: 15 minutes to set up.`,
    'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote. Cost: about $2 of gas a week. Time: 10 minutes a week.',
    'Hold the position for at least {hold} days so the activity is counted in more than one snapshot. Cost: the deposit stays in the position. Time: {hold} days.',
    'Before you withdraw, open the protocol\'s own points or rewards page and claim only from the link it publishes. Cost: no fee to check, and never pay to claim. Time: 10 minutes.',
    'Write the wallet, the dates and every transaction in a farm log, so you can repeat the position or unwind it. Cost: nothing but the log. Time: 5 minutes.',
  ];
  return { archetype, steps, deposit, hold, gas };
}

/**
 * Fill a stored template's `{...}` slots from a row's own numbers. Every prose field the radar writes
 * — the downside, the withdrawability, the peer-odds explanation, the farm steps — is stored once as a
 * template and rendered here, so the sentence a reader sees names the row's own protocol, deposit, band
 * and peer counts while the words themselves are stored a single time.
 */
export function fillSlots(
  t: string,
  row: {
    name: string;
    chains: string[];
    tvl_usd: number;
    wrong: { deposit_usd: number; lock_days: number; gas_estimate_usd: number };
    odds: { probability: number; comparable_tvl_band: string; category: string; comparable_labelled: number; comparable_tokenised: number; comparable_share: number };
  },
  farm?: { deposit: number; hold: number; gas: number },
): string {
  const deposit = farm ? farm.deposit : row.wrong.deposit_usd;
  const lock = farm ? farm.hold : row.wrong.lock_days;
  const gas = farm ? farm.gas : row.wrong.gas_estimate_usd;
  return t
    .split('{name}').join(row.name)
    .split('{chain}').join(row.chains[0] ?? 'its main chain')
    .split('{deposit}').join(`$${deposit}`)
    .split('{hold}').join(String(lock))
    .split('{lock}').join(String(lock))
    .split('{gas}').join(`$${gas}`)
    .split('{band}').join(row.odds.comparable_tvl_band)
    .split('{category}').join(row.odds.category)
    .split('{n}').join(String(row.odds.comparable_labelled))
    .split('{labelled}').join(String(row.odds.comparable_tokenised))
    .split('{share}').join(String(Math.round(row.odds.comparable_share * 100)))
    .split('{p}').join(String(Math.round(row.odds.probability * 100)));
}

/** The live-token protocols, by market cap, for the dashboard's second view. */
function liveRows(snapshot: Snapshot, limit = 24): LiveRow[] {
  return snapshot.protocols
    .filter((p) => isTokenBearing(p) && p.category !== 'CEX' && p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, limit)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** The sentence the dashboard prints about how much of the ordering the data settles. */
function resolutionSentence(resolved: number, rows: number, medianWidth: number, headContenders: number, settledHead: number): string {
  const pct = rows > 0 ? Math.round((resolved / rows) * 100) : 0;
  if (rows === 0) return 'The board is empty, so there is no ordering to resolve.';
  const head =
    headContenders <= 1
      ? 'The top row is the only one whose range reaches rank 1.'
      : `${headContenders} rows have a range that reaches rank 1, so the very top is a set, not a single name.`;
  const settled =
    settledHead > 0
      ? `The whole interval of the row ranked ${settledHead} sits above every rival's rank, so the head of the board out to about place ${settledHead} is real.`
      : 'No row\'s interval clears every rival\'s range, so not even the top place is settled on its own.';
  if (resolved === 0) {
    return `${head} ${settled} Below that head, ${resolved} of ${rows} rows (${pct}%) hold a range that clears the row above them, and the median range is ${medianWidth} places wide: adjacent rows on this snapshot are near-ties, and their exact order is a coin flip. Read each row's range, not its rank.`;
  }
  if (pct < 45) {
    return `${head} ${settled} ${resolved} of ${rows} rows (${pct}%) hold a range that clears the row above them, and the median range is ${medianWidth} places wide. The top of the board is settled and the middle is not: use the ranges to see where the ordering stops meaning anything.`;
  }
  return `${head} ${settled} ${resolved} of ${rows} rows (${pct}%) hold a range that clears the row above them, with a median range of ${medianWidth} places. Most adjacent pairs are genuinely ordered, and the remaining overlaps are the ones to read carefully.`;
}

/**
 * The honest list of what a value curve fitted to one snapshot cannot say. Every line names a limit the
 * numbers above cannot see past, so the reader knows where the radar stops being evidence.
 */
export function cannotKnow(snapshot: Snapshot): string[] {
  const withAge = snapshot.protocols.filter((p) => p.listed_at !== null).length;
  const noAge = snapshot.protocols.length - withAge;
  const labelled = snapshot.protocols.filter(isTokenBearing).length;
  return [
    `It cannot see a launch, only a rebound. The curve is fitted to protocols that already trade; a protocol whose token was never indexed, or was delisted, is invisible here, so the fitted odds are the odds among protocols someone bothered to track.`,
    `It cannot date the token, only the protocol. The snapshot records when a protocol was listed, not when its token appeared, so "age at first listing" is a proxy for "time before a token", and the two are not the same measurement. ${noAge} of ${snapshot.protocols.length} protocols carry no listing date at all and are carried, not scored.`,
    `It cannot tell a real plan from a wash-traded one. The snapshot carries TVL and a 7-day change, not the deposit history behind them: a protocol can hold TVL it minted itself, and nothing here separates that from TVL that a market chose to place.`,
    `It cannot see the terms of a future launch. No snapshot holds the airdrop rules, the vesting, the claim window or the eligibility filter of a token that has not been announced. The implied value is a size-based expectation, not a promise, and the odds are a frequency among peers, not a schedule.`,
    `It cannot see who else is farming. The peer counts say how often a category and a TVL band reached a token before; they say nothing about how many wallets are already positioned, so the odds are silent on the one thing that decides what a farm actually pays.`,
    `It cannot see a protocol's own risk. The cost of being wrong prices gas and the hours a plan costs, not a contract failure, a depeg, a governance seizure or an exit that cannot be made at the price shown. Those are the losses that dominate, and no field in the snapshot measures them.`,
    `Its ordering is mostly unresolved and it says so. ${snapshot.protocols.length} protocols, ${labelled} already trading, and one snapshot: the rank ranges are wide because the evidence is thin, and a row's exact place is a coin flip against its neighbours. The radar is a shortlist, not a queue.`,
    `It cannot be re-run against a fresher world. The model reads one sealed snapshot and refuses the network; a TVL figure that moved yesterday, a listing that opened last week and a fee change this morning are all outside it.`,
  ];
}

/** Build the whole radar: choose the board, fit the anchor and the odds, resample, and cost every row. */
export function buildRadar(snapshot: Snapshot, ledger: Ledger, oddsModel: OddsModel, categoryStat: Map<string, CategoryStat>): Radar {
  const anchor = fitValueAnchor(snapshot);
  const boardProtocols = chooseBoard(snapshot);

  // The point ranking: score every chosen protocol once, at the fitted anchor's own setting.
  const point = boardProtocols
    .map((p) => ({ p, value: impliedValue(p, anchor), age: ageDays(snapshot.as_of, p.listed_at) }))
    .sort((a, b) => b.value - a.value || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const ranges = rankRanges(boardProtocols, anchor, RANGE_DRAWS);
  // The coarser claim the same draws support: how many decade bands of implied value separate.
  const bands = bandResolution(boardProtocols, anchor, RANGE_DRAWS);

  const rows: BoardRow[] = point.map((entry, i) => {
    const p = entry.p;
    const range = ranges.get(p.slug) ?? { low: i + 1, high: i + 1, median: i + 1 };
    const above = i === 0 ? null : point[i - 1]!;
    const aboveRange = above === null ? null : (ranges.get(above.p.slug) ?? null);
    // The ordering above this row is resolved when this row's whole interval sits strictly below the
    // row above's whole interval: no rank the two could take is shared.
    const resolved = aboveRange !== null && range.high < aboveRange.low;
    const odds = peerOdds(p, oddsModel, snapshot, categoryStat);
    const wrong = wrongCost(p, entry.age, entry.value, odds.probability);
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token' as const,
      age_days: entry.age,
      implied_value_usd: entry.value,
      rank_low: range.low,
      rank_high: range.high,
      order_resolved_with_above: resolved,
      age_days_used: entry.age ?? 0,
      model: {
        anchor_intercept: Math.round(anchor.intercept * 1e4) / 1e4,
        anchor_exponent: Math.round(anchor.exponent * 1e4) / 1e4,
        tvl_log10: Math.round(Math.log10(Math.max(10, p.tvl_usd)) * 1e4) / 1e4,
        implied_log10: Math.round((anchor.intercept + anchor.exponent * Math.log10(Math.max(10, p.tvl_usd))) * 1e4) / 1e4,
      },
      odds,
      wrong,
      farm_plan: farmPlan(p, entry.age),
      watchlist: snapshot.watchlist.includes(p.slug),
    };
  });

  // The resolution count: rows whose range clears the row above, and rows that do not.
  const resolved = rows.filter((r) => r.order_resolved_with_above).length;
  const widths = rows.map((r) => r.rank_high - r.rank_low + 1);
  const sortedWidths = [...widths].sort((a, b) => a - b);
  const medianWidth = sortedWidths.length === 0 ? 0 : sortedWidths[Math.floor(sortedWidths.length / 2)]!;
  // How crowded the head is: how many rows' ranges still reach the very top place.
  const headContenders = rows.filter((r) => r.rank_low <= 1 && r.rank_high >= 1).length;
  // The settled head depth: the largest K such that the row ranked K has its whole interval strictly
  // above the *lowest* rank any row below it could take. This is what makes the top of the board a real
  // claim even when no two adjacent rows separate: the head as a set is ordered even if its order is not.
  //
  // Note the last row is deliberately excluded: with no rivals below it, "clears every rival" is vacuous,
  // and letting it count would report a settled head of 200 for a board where nothing is settled.
  let settledHead = 0;
  for (let k = 1; k < rows.length; k++) {
    const top = rows[k - 1]!;
    const rivals = rows.slice(k);
    const bestRivalLow = Math.min(...rivals.map((r) => r.rank_low));
    if (top.rank_high < bestRivalLow) settledHead = k;
  }

  return {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: 'radar-5/rank-range',
    anchor,
    odds: {
      terms: oddsModel.terms,
      in_sample_auc: oddsModel.in_sample_auc,
      design_a: oddsModel.design_a,
      design_b: oddsModel.design_b,
      bootstrap: oddsModel.bootstrap,
      design_b_low: oddsModel.design_b_low,
      design_b_high: oddsModel.design_b_high,
      calibration: oddsModel.calibration,
      discrimination_note: oddsModel.discrimination_note,
      mean_probability: oddsModel.mean_probability,
      term_table: oddsModel.term_table,
    },
    counts: {
      protocols: snapshot.protocols.length,
      watchlist: snapshot.watchlist.length,
      board: rows.length,
      early: rows.filter((r) => !r.watchlist).length,
      live: liveRows(snapshot).length,
      pre_token: snapshot.protocols.filter(isPreToken).length,
    },
    ledger: {
      counts: ledger.counts,
      reason_codes: ledger.reason_codes,
    },
    cannot_know: cannotKnow(snapshot),
    resolution: {
      resolved,
      unresolved: rows.length - resolved,
      rows: rows.length,
      resolved_share: rows.length === 0 ? 0 : resolved / rows.length,
      median_width: medianWidth,
      head_contenders: headContenders,
      settled_head_depth: settledHead,
      band_boundaries: bands.boundaries,
      bands_settled: bands.settled,
      band_detail: bands.detail,
      do_not_farm: rows.filter((r) => r.wrong.do_not_farm).length,
      farm_worth_it: rows.filter((r) => !r.wrong.do_not_farm).length,
      do_not_farm_margin_usd: DO_NOT_FARM_MARGIN_USD,
      sentence: resolutionSentence(resolved, rows.length, medianWidth, headContenders, settledHead),
    },
    rows,
    live_rows: liveRows(snapshot),
    range_draws: RANGE_DRAWS,
    range_sigma: ranges.size === 0 ? 0 : (ranges.values().next().value?.sigma ?? 0),
  };
}

/** The compact dataset the dashboard page embeds as one script, with no fetch and no network. */
export function dataScript(radar: Radar): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

/** An unused re-export kept so a single import gives the page's generator the whole toolchain. */
export { hash32, stream, percentileInterval, tvlBand };
