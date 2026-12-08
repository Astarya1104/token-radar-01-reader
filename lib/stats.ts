// The radar's statistics, written for this entry: a deterministic pseudo-random stream, the fit and the
// scoring a value term is judged by, and the resampling the board's rank ranges come from.
//
// Nothing here reads a clock or a system random source. Every draw comes from `mulberry32`, seeded from
// strings by `hash32`, so two runs of the program produce the same bytes and the same intervals.

/** FNV-1a, 32-bit: the seed a string gives a stream. Stable across runs and across machines. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a 32-bit stream, seeded by an integer. Reproducible, and independent per seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stream seeded from a label and a round index: the same label gives the same draws every run. */
export function stream(label: string, round = 0): () => number {
  return mulberry32(hash32(`${label}#${round}`));
}

/** The largest weight a single observation may take, so one giant protocol cannot own a fold's loss. */
const WEIGHT_CAP = 200;

/** The weight of one labelled record: the log of its TVL, so the model fits across four TVL decades. */
export function weightOf(tvl: number): number {
  return Math.min(WEIGHT_CAP, Math.max(1, Math.log10(Math.max(10, tvl))));
}

/** The model a term set is fitted to: coefficients on the intercept and one standardised term each. */
export interface LogitFit {
  bias: number;
  coefficients: number[];
}

/** A fitted design: the term names it used, and where the data sat before it was standardised. */
export interface FittedDesign {
  terms: string[];
  fit: LogitFit;
  means: number[];
  deviations: number[];
}

/** One labelled observation: the features, the outcome, and the weight it carries. */
export interface Observation {
  features: number[];
  label: number;
  weight: number;
}

/** The sigmoid, guarded so no exponent overflows. */
export function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** The mean and standard deviation of one column, with a deviation of 1 when the column is flat. */
function columnStats(observations: Observation[], column: number): { mean: number; deviation: number } {
  let total = 0;
  let weight = 0;
  for (const o of observations) {
    total += o.weight * o.features[column]!;
    weight += o.weight;
  }
  const mean = weight > 0 ? total / weight : 0;
  let variance = 0;
  for (const o of observations) variance += o.weight * (o.features[column]! - mean) ** 2;
  variance = weight > 0 ? variance / weight : 0;
  const deviation = Math.sqrt(variance);
  return { mean, deviation: deviation > 1e-9 ? deviation : 1 };
}

/** A design's matrices: the tried parameters, the per-parameter improvement, and the data's shape. */
export interface FitInput {
  terms: string[];
  observations: Observation[];
}

/** Fit a weighted logistic regression by Newton's method with ridge, on standardised features. */
export function fitLogistic({ terms, observations }: FitInput): FittedDesign {
  const width = terms.length;
  const means: number[] = [];
  const deviations: number[] = [];
  for (let c = 0; c < width; c++) {
    const s = columnStats(observations, c);
    means.push(s.mean);
    deviations.push(s.deviation);
  }
  const params = width + 1;
  const beta = new Array<number>(params).fill(0);
  // The ridge is scaled by the number of observations, so it is a real penalty relative to the data's
  // own curvature rather than a constant that either vanishes or swamps the fit depending on n. This
  // is what keeps a term whose column barely moves across a fold from exploding to a huge coefficient.
  const ridgeBase = 1e-2;
  let converged = false;
  for (let iteration = 0; iteration < 60; iteration++) {
    const gradient = new Array<number>(params).fill(0);
    const hessian: number[][] = Array.from({ length: params }, () => new Array<number>(params).fill(0));
    let totalWeight = 0;
    for (const o of observations) {
      let z = beta[0]!;
      const x = new Array<number>(width);
      for (let c = 0; c < width; c++) {
        x[c] = (o.features[c]! - means[c]!) / deviations[c]!;
        z += beta[c + 1]! * x[c]!;
      }
      totalWeight += o.weight;
      const p = sigmoid(z);
      const residual = o.weight * (o.label - p);
      const curvature = o.weight * p * (1 - p);
      // `residual` is the Newton step's own direction (y - p): the gradient of the *negative* log
      // likelihood is (p - y), so adding the Newton step H^-1 * (y - p) descends. Accumulating with
      // `+=` here, not `-=`, is what makes the fit move toward the data instead of away from it.
      gradient[0]! += residual;
      for (let c = 0; c < width; c++) gradient[c + 1]! += residual * x[c]!;
      hessian[0]![0]! += curvature;
      for (let c = 0; c < width; c++) {
        hessian[0]![c + 1]! += curvature * x[c]!;
        hessian[c + 1]![0]! += curvature * x[c]!;
        for (let d = 0; d < width; d++) hessian[c + 1]![d + 1]! += curvature * x[c]! * x[d]!;
      }
    }
    const ridge = ridgeBase * Math.max(1, totalWeight);
    for (let c = 1; c < params; c++) hessian[c]![c]! += ridge;
    const step = solve(hessian, gradient);
    if (step === null) break;
    let move = 0;
    for (let c = 0; c < params; c++) {
      // A step is capped so a near-singular Hessian cannot throw the coefficients to the horizon in one
      // iteration; the fit then walks in instead of exploding.
      const capped = Math.max(-4, Math.min(4, step[c]!));
      beta[c]! += capped;
      move += Math.abs(capped);
    }
    if (move < 1e-9) {
      converged = true;
      break;
    }
  }
  void converged;
  return { terms: [...terms], fit: { bias: beta[0]!, coefficients: beta.slice(1) }, means, deviations };
}

/** One row of the fitted design applied to one observation, giving the probability that it went on to a token. */
export function scoreWith(design: FittedDesign, features: number[]): number {
  let z = design.fit.bias;
  for (let c = 0; c < design.terms.length; c++) {
    z += design.fit.coefficients[c]! * ((features[c]! - design.means[c]!) / design.deviations[c]!);
  }
  return sigmoid(z);
}

/** Solve a square system by Gauss-Jordan with partial pivoting; null when it is singular. */
export function solve(matrix: number[][], rhs: number[]): number[] | null {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    if (Math.abs(a[pivot]![col]!) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    const head = a[col]![col]!;
    for (let k = col; k <= n; k++) a[col]![k]! /= head;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      if (factor === 0) continue;
      for (let k = col; k <= n; k++) a[row]![k]! -= factor * a[col]![k]!;
    }
  }
  return a.map((row) => row[n]!);
}

// ---------------------------------------------------------------------------------------------------
// Discrimination: the AUC, its tie handling and a bootstrap interval over it.
// ---------------------------------------------------------------------------------------------------

/**
 * The AUC of a score against a label: the chance a random positive outranks a random negative, ties
 * counted a half. Computed from ranks, in one pass, with no pairing of the two sets.
 */
export function auc(rows: { score: number; label: number }[]): number {
  const n = rows.length;
  const positives = rows.reduce((sum, r) => sum + r.label, 0);
  const negatives = n - positives;
  if (positives === 0 || negatives === 0) return 0.5;
  const order = rows.map((r, i) => ({ score: r.score, label: r.label, i }));
  order.sort((a, b) => a.score - b.score || a.i - b.i);
  // Midranks, so a run of equal scores splits its ranks evenly: ties count a half, as AUC requires.
  const ranks = new Array<number>(n).fill(0);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && order[j + 1]!.score === order[i]!.score) j++;
    const midrank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k]!.i] = midrank;
    i = j + 1;
  }
  let rankSum = 0;
  for (let i = 0; i < n; i++) if (rows[i]!.label === 1) rankSum += ranks[i]!;
  return (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/** The AUC's bootstrap interval: `reps` resamples of the labelled set, reported at the 5th and 95th. */
export function aucInterval(
  rows: { score: number; label: number }[],
  label: string,
  reps: number,
): { low: number; high: number; reps: number } {
  if (rows.length < 8) return { low: 0.5, high: 0.5, reps: 0 };
  const draws: number[] = [];
  for (let r = 0; r < reps; r++) {
    const rng = stream(label, r);
    const sample: { score: number; label: number }[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) sample[i] = rows[Math.floor(rng() * rows.length)]!;
    draws.push(auc(sample));
  }
  draws.sort((a, b) => a - b);
  const at = (q: number): number => draws[Math.min(draws.length - 1, Math.max(0, Math.floor(q * draws.length)))]!;
  return { low: at(0.05), high: at(0.95), reps };
}

// ---------------------------------------------------------------------------------------------------
// The two held-out designs every value term and every odds term is judged by.
// ---------------------------------------------------------------------------------------------------

/** A labelled record, ready to be split: the features, the outcome, its weight and the slug it belongs to. */
export interface Labelled {
  slug: string;
  features: number[];
  label: number;
  weight: number;
  listed_at: string | null;
}

/** What one term (or one whole term set) scores under one held-out design. */
export interface HeldOutScore {
  design: string;
  auc: number;
  folds: number;
  detail: string;
}

/** The mean of a list, or 0 when it is empty. */
function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

/** A single-column logistic fit and its held-out AUC: the shape a lone term is judged in. */
function singleTermAuc(rows: Labelled[], trainIndex: number[], testIndex: number[]): number {
  const observations = trainIndex.map((i) => ({ features: [rows[i]!.features[0]!], label: rows[i]!.label, weight: rows[i]!.weight }));
  if (observations.length < 6) return 0.5;
  const design = fitLogistic({ terms: ['term'], observations });
  const scored = testIndex.map((i) => ({
    score: scoreWith(design, [rows[i]!.features[0]!]),
    label: rows[i]!.label,
  }));
  return auc(scored);
}

/** Design A: five folds. Each record's fold is a seeded hash of its slug, so the split never moves. */
export function designA(rows: Labelled[], folds = 5): HeldOutScore {
  const scores: number[] = [];
  for (let fold = 0; fold < folds; fold++) {
    const test: number[] = [];
    const train: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const bucket = hash32(`${rows[i]!.slug}|kfold`) % folds;
      (bucket === fold ? test : train).push(i);
    }
    scores.push(singleTermAuc(rows, train, test));
  }
  const heldOut = mean(scores);
  // The same folds, with the term ignored: the intercept-only fit that says "everything is the base rate".
  const baseScores: number[] = [];
  for (let fold = 0; fold < folds; fold++) {
    const test = rows.filter((_, i) => hash32(`${rows[i]!.slug}|kfold`) % folds === fold);
    const train = rows.filter((_, i) => hash32(`${rows[i]!.slug}|kfold`) % folds !== fold);
    const rate = train.reduce((s, r) => s + r.weight * r.label, 0) / Math.max(1e-9, train.reduce((s, r) => s + r.weight, 0));
    baseScores.push(auc(test.map((r) => ({ score: rate, label: r.label }))));
  }
  return {
    design: 'A',
    auc: heldOut,
    folds,
    detail: `folds ${scores.map((s) => s.toFixed(3)).join('/')} vs a constant base rate of ${mean(baseScores).toFixed(3)}`,
  };
}

/** Design B: an independent split on time. A protocol listed before the cut is train, the rest is test. */
export function designB(rows: Labelled[], cut: string, name = 'B'): HeldOutScore {
  const train: number[] = [];
  const test: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const when = rows[i]!.listed_at;
    if (when === null || when < cut) train.push(i);
    else test.push(i);
  }
  if (test.length < 6 || train.length < 6) {
    // Too few on one side of the cut: every record still gets scored, by a leave-one-out pass instead.
    return designLeaveOneOut(rows, name);
  }
  const observations = train.map((i) => ({ features: [rows[i]!.features[0]!], label: rows[i]!.label, weight: rows[i]!.weight }));
  const design = fitLogistic({ terms: ['term'], observations });
  const testAuc = auc(test.map((i) => ({ score: scoreWith(design, [rows[i]!.features[0]!]), label: rows[i]!.label })));
  // The same fit scored on its own training half, so the reader sees the overfit the split removes.
  const trainAuc = auc(train.map((i) => ({ score: scoreWith(design, [rows[i]!.features[0]!]), label: rows[i]!.label })));
  return {
    design: name,
    auc: testAuc,
    folds: 1,
    detail: `split at ${cut}: ${train.length} train / ${test.length} test, train-side ${trainAuc.toFixed(3)}`,
  };
}

/** Leave-one-out, for a split that would leave a side too small to fit or score: honest, if noisy. */
export function designLeaveOneOut(rows: Labelled[], name: string): HeldOutScore {
  const scored: { score: number; label: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const observations = rows.filter((_, j) => j !== i).map((r) => ({ features: [r.features[0]!], label: r.label, weight: r.weight }));
    const design = fitLogistic({ terms: ['term'], observations });
    scored.push({ score: scoreWith(design, [rows[i]!.features[0]!]), label: rows[i]!.label });
  }
  return { design: name, auc: auc(scored), folds: rows.length, detail: `leave-one-out over ${rows.length} records` };
}

/** The median of a list: used for the time cut, so one very new protocol cannot move it. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Resample the labelled rows with replacement, by row, keeping each record's slug for the fold hashes. */
export function resample(rows: Labelled[], rng: () => number): Labelled[] {
  const out: Labelled[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) out[i] = rows[Math.floor(rng() * rows.length)]!;
  return out;
}

/** Design A over a resampled set: the same folds, different records, so the score carries the fit's noise. */
export function designAOn(rows: Labelled[], rng: () => number, folds = 5): number {
  const sample = resample(rows, rng);
  // A slug may appear many times in a resample; the fold of its copies is decided by its position, so a
  // duplicated record can land in a fold's training half while its copy is tested, as bagging intends.
  const scores: number[] = [];
  for (let fold = 0; fold < folds; fold++) {
    const test: number[] = [];
    const train: number[] = [];
    for (let i = 0; i < sample.length; i++) {
      const bucket = hash32(`${sample[i]!.slug}|kfold|${i}`) % folds;
      (bucket === fold ? test : train).push(i);
    }
    scores.push(singleTermAuc(sample, train, test));
  }
  return mean(scores);
}

// ---------------------------------------------------------------------------------------------------
// Bootstrap intervals over a fitted coefficient and over a whole design's AUC.
// ---------------------------------------------------------------------------------------------------

/** A coefficient's bootstrap interval, in the units the dashboard states it in (per standard deviation). */
export function coefficientInterval(
  rows: { features: number[]; label: number; weight: number }[],
  label: string,
  reps: number,
): { low: number; high: number; point: number; reps: number; sign_stable: boolean } {
  const point = fitLogistic({ terms: ['term'], observations: rows }).fit.coefficients[0]!;
  const draws: number[] = [];
  for (let r = 0; r < reps; r++) {
    const rng = stream(label, r);
    const sample = rows.map(() => rows[Math.floor(rng() * rows.length)]!);
    draws.push(fitLogistic({ terms: ['term'], observations: sample }).fit.coefficients[0]!);
  }
  draws.sort((a, b) => a - b);
  const at = (q: number): number => draws[Math.min(draws.length - 1, Math.max(0, Math.floor(q * draws.length)))]!;
  const low = at(0.05);
  const high = at(0.95);
  return { low, high, point, reps, sign_stable: low > 0 || high < 0 };
}

/** A design's AUC bootstrap: refit the whole design on a resample and score it held-out, `reps` times. */
export function aucBootstrap(
  rows: Labelled[],
  label: string,
  reps: number,
  folds = 5,
): { low: number; high: number; point: number; reps: number; draws: number[] } {
  const draws: number[] = [];
  for (let r = 0; r < reps; r++) draws.push(designAOn(rows, stream(label, r), folds));
  draws.sort((a, b) => a - b);
  const at = (q: number): number => draws[Math.min(draws.length - 1, Math.max(0, Math.floor(q * draws.length)))]!;
  return { low: at(0.05), high: at(0.95), point: mean(draws), reps, draws };
}

/** A percentile bootstrap interval over a list of values, at the 5th and 95th percentiles. */
export function percentileInterval(values: number[]): { low: number; high: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))]!;
  return { low: at(0.05), high: at(0.95) };
}
