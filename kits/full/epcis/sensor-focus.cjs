'use strict';

// Opt-in prefix-monotonic online changepoint detection (FOCuS / functional
// online CUSUM pattern: Dilillo et al. arXiv:2312.08817 Poisson-FOCuS &
// Romano et al. arXiv:2110.08205 / JMLR 2023 Gaussian-FOCuS) and irregular-
// sampling interval-weighted statistics (arXiv:1304.6616) for EPCIS sensor
// series (v0.14.0).
//
// Nothing here runs unless a caller requests method: 'focus-online' or
// intervalWeighted: true. Default k-NN sensorTraceAnomaly output is unchanged.

const { check } = require('./profile.cjs');

const round6 = n => Number(n.toFixed(6));

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function deltaTime(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return Number(b - a) / 1e6;
  return Number(b) - Number(a);
}

// ---------------------------------------------------------------------------
// 1. Exact Gaussian-FOCuS quadratic functional envelope (causal, O(log t))
// ---------------------------------------------------------------------------

// Each candidate represents a changepoint starting at startIdx with
// quadratic log-likelihood q(d) = s * d - 0.5 * n * d^2 for shift d > 0.
// Differences (n_a - n_b) and (s_a - s_b) are invariant as future points
// arrive, so concave upper-envelope pruning is exact and strictly causal.
function updateFocusEnvelope(envelope, signedZ, idx) {
  const next = [];
  for (let i = 0; i < envelope.length; i++) {
    const c = envelope[i];
    const n = c.n + 1;
    const s = c.s + signedZ;
    if (s > 0) next.push({ startIdx: c.startIdx, n, s });
  }
  if (signedZ > 0) {
    next.push({ startIdx: idx, n: 1, s: signedZ });
  }
  // Drop any older candidate strictly dominated everywhere on d > 0 by a newer
  // candidate with smaller n and >= s.
  const pruned = [];
  for (let i = 0; i < next.length; i++) {
    const cur = next[i];
    while (pruned.length > 0 && pruned[pruned.length - 1].s <= cur.s) {
      pruned.pop();
    }
    // Three-point FOCuS dominance: given n_a > n_b > n_c, c_b is dominated
    // on d > 0 whenever intersection(a, b) >= intersection(b, c):
    //   (s_a - s_b) / (n_a - n_b) >= (s_b - s_c) / (n_b - n_c)
    while (pruned.length >= 2) {
      const a = pruned[pruned.length - 2];
      const b = pruned[pruned.length - 1];
      const lhs = (a.s - b.s) * (b.n - cur.n);
      const rhs = (b.s - cur.s) * (a.n - b.n);
      if (lhs >= rhs) pruned.pop();
      else break;
    }
    pruned.push(cur);
  }
  return pruned;
}

function evaluateEnvelope(envelope, minShift) {
  let bestScore = 0;
  let bestStartIdx = null;
  for (let i = 0; i < envelope.length; i++) {
    const { n, s, startIdx } = envelope[i];
    if (s <= 0 || n <= 0) continue;
    const dStar = Math.max(minShift, s / n);
    const score = dStar * s - 0.5 * n * dStar * dStar;
    if (score > bestScore) {
      bestScore = score;
      bestStartIdx = startIdx;
    }
  }
  return { score: bestScore, startIdx: bestStartIdx };
}

function focusOnlineDetect(points, options = {}) {
  const warmup = options.warmup === undefined ? 6 : Number(options.warmup);
  const threshold = options.threshold === undefined ? 15 : Number(options.threshold);
  const minShift = options.minShift === undefined ? 1.5 : Number(options.minShift);
  const scaleFloor = options.scaleFloor === undefined ? 0.25 : Number(options.scaleFloor);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  check(Number.isSafeInteger(warmup) && warmup >= 3, 'warmup', 'expected an integer >= 3', 'InvalidInput');
  check(Number.isFinite(threshold) && threshold > 0, 'threshold', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(minShift) && minShift >= 0, 'minShift', 'expected a non-negative number', 'InvalidInput');
  check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');

  if (points.length <= warmup) {
    return {
      scored: false,
      baseline: null,
      flaggedIndices: [],
      flaggedPoints: [],
      intervals: [],
      causalTimeGaps: [],
    };
  }

  // Strictly causal warmup baseline computed from points [0 .. warmup-1] ONLY.
  // Never revised by future points, guaranteeing exact prefix monotonicity.
  const initVals = points.slice(0, warmup).map(p => p.value);
  const mu0 = median(initVals);
  const mad0 = median(initVals.map(v => Math.abs(v - mu0)));
  const sigma0 = Math.max(scaleFloor, 1.4826 * mad0);

  const pastGaps = [];
  for (let i = 1; i < warmup; i++) {
    const dt = deltaTime(points[i - 1].t, points[i].t);
    if (dt > 0) pastGaps.push(dt);
  }

  let upper = [];
  let lower = [];
  const flaggedPoints = [];
  const causalTimeGaps = [];

  for (let i = warmup; i < points.length; i++) {
    const dt = deltaTime(points[i - 1].t, points[i].t);
    const medGap = median(pastGaps);
    if (medGap !== null && medGap > 0 && dt > medGap * timeGapFactor) {
      causalTimeGaps.push({
        index: i,
        startIdx: i - 1,
        endIdx: i,
        startT: points[i - 1].tRaw ?? points[i - 1].t,
        endT: points[i].tRaw ?? points[i].t,
        ratio: round6(dt / medGap),
        evidenceEventIDs: points[i - 1].eventID && points[i].eventID
          ? [...new Set([points[i - 1].eventID, points[i].eventID])].sort() : [],
      });
      // Reset streaming envelopes causally across a dropout gap.
      upper = [];
      lower = [];
    }
    if (dt > 0) pastGaps.push(dt);

    const z = (points[i].value - mu0) / sigma0;
    upper = updateFocusEnvelope(upper, z, i);
    lower = updateFocusEnvelope(lower, -z, i);

    const up = evaluateEnvelope(upper, minShift);
    const down = evaluateEnvelope(lower, minShift);
    const best = up.score >= down.score
      ? { score: up.score, startIdx: up.startIdx, direction: 'up' }
      : { score: down.score, startIdx: down.startIdx, direction: 'down' };

    if (best.score >= threshold) {
      flaggedPoints.push({
        index: i,
        t: points[i].t,
        tRaw: points[i].tRaw ?? points[i].t,
        score: round6(best.score),
        zScore: round6(z),
        direction: best.direction,
        changepointStartIdx: best.startIdx,
        eventID: points[i].eventID ?? null,
      });
      // Causal post-alarm reset (Page's CUSUM): isolates spikes without alert
      // bleed while immediately re-arming for sustained excursions.
      upper = [];
      lower = [];
    }
  }

  // Merge adjacent same-direction flagged indices into contiguous intervals.
  const intervals = [];
  for (const fp of flaggedPoints) {
    const last = intervals[intervals.length - 1];
    if (last && fp.index === last.endIdx + 1 && fp.direction === last.direction) {
      last.endIdx = fp.index;
      last.endT = fp.tRaw;
      last.endValT = fp.t;
      last.score = Math.max(last.score, fp.score);
      if (fp.eventID) last.evidenceEventIDs = [...new Set([...last.evidenceEventIDs, fp.eventID])].sort();
    } else {
      intervals.push({
        startIdx: fp.index,
        endIdx: fp.index,
        startT: fp.tRaw,
        endT: fp.tRaw,
        startValT: fp.t,
        endValT: fp.t,
        score: fp.score,
        direction: fp.direction,
        evidenceEventIDs: fp.eventID ? [fp.eventID] : [],
      });
    }
  }

  return {
    scored: true,
    baseline: { warmup, median: round6(mu0), scale: round6(sigma0) },
    flaggedIndices: flaggedPoints.map(x => x.index),
    flaggedPoints,
    intervals,
    causalTimeGaps,
  };
}

// Exhaustive mathematical prefix-monotonicity check for a single series:
// verifies that for every prefix length L in [1..N], the set of flagged point
// indices in points[0..L-1] equals fullFlagged.filter(idx < L) with zero
// retroactive additions or revocations.
function checkFocusPrefixMonotonicity(points, options = {}) {
  const full = focusOnlineDetect(points, options);
  const fullSet = new Set(full.flaggedIndices);
  let checks = 0;
  let violations = 0;
  const violationCases = [];
  for (let L = 1; L < points.length; L++) {
    checks++;
    const sub = focusOnlineDetect(points.slice(0, L), options);
    const expected = [...fullSet].filter(idx => idx < L).sort((a, b) => a - b);
    const actual = sub.flaggedIndices;
    if (expected.length !== actual.length || expected.some((v, i) => v !== actual[i])) {
      violations++;
      if (violationCases.length < 20) violationCases.push({ prefixLength: L, expected, actual });
    }
  }
  return { checks, violations, monotonic: violations === 0, violationCases };
}

// ---------------------------------------------------------------------------
// 2. Irregular-sampling interval-weighted statistics (arXiv:1304.6616)
// ---------------------------------------------------------------------------

function intervalWeightedStatistics(points, options = {}) {
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');
  const n = points.length;
  if (n === 0) return null;

  const vals = points.map(p => p.value);
  const uMean = vals.reduce((a, b) => a + b, 0) / n;
  const uVar = vals.reduce((a, b) => a + (b - uMean) * (b - uMean), 0) / n;
  const uStd = Math.sqrt(uVar);

  if (n === 1) {
    return {
      points: 1,
      unweightedMean: round6(uMean),
      weightedMean: round6(uMean),
      meanShift: 0,
      unweightedStd: 0,
      weightedStd: 0,
      effectiveSampleSize: 1,
      effectiveSampleRatio: 1,
      samplingIrregularity: 0,
      cappedGaps: 0,
      caveat: 'Interval-weighted statistics adjust for uneven timestamp spacing; they summarize sampled readings and do not reconstruct unobserved values during gaps.',
    };
  }

  const rawGaps = [];
  for (let i = 1; i < n; i++) {
    const dt = deltaTime(points[i - 1].t, points[i].t);
    rawGaps.push(dt > 0 ? dt : 0);
  }
  const positiveGaps = rawGaps.filter(g => g > 0);
  const medGap = median(positiveGaps);
  const gapCap = medGap !== null && medGap > 0 ? medGap * timeGapFactor : Infinity;
  let cappedGaps = 0;
  const effGaps = rawGaps.map(g => {
    if (g > gapCap) { cappedGaps++; return gapCap; }
    return g;
  });

  // Trapezoidal / half-adjacent spacing weights:
  //   w_0 = 0.5 * dt_1, w_i = 0.5 * (dt_i + dt_{i+1}), w_{n-1} = 0.5 * dt_{n-1}
  const weights = new Array(n);
  weights[0] = 0.5 * effGaps[0];
  for (let i = 1; i < n - 1; i++) weights[i] = 0.5 * (effGaps[i - 1] + effGaps[i]);
  weights[n - 1] = 0.5 * effGaps[n - 2];

  const sumW = weights.reduce((a, b) => a + b, 0);
  const normW = sumW > 0 ? weights.map(w => w / sumW) : weights.map(() => 1 / n);

  const wMean = vals.reduce((acc, v, i) => acc + normW[i] * v, 0);
  const wVar = vals.reduce((acc, v, i) => acc + normW[i] * (v - wMean) * (v - wMean), 0);
  const wStd = Math.sqrt(Math.max(0, wVar));
  const sumW2 = normW.reduce((acc, w) => acc + w * w, 0);
  const nEff = sumW2 > 0 ? 1 / sumW2 : n;

  // Sampling irregularity = CV of raw positive gaps (0 for perfectly uniform sampling).
  let samplingIrregularity = 0;
  if (positiveGaps.length > 1) {
    const gMean = positiveGaps.reduce((a, b) => a + b, 0) / positiveGaps.length;
    const gVar = positiveGaps.reduce((a, b) => a + (b - gMean) * (b - gMean), 0) / positiveGaps.length;
    samplingIrregularity = gMean > 0 ? Math.sqrt(gVar) / gMean : 0;
  }

  return {
    points: n,
    unweightedMean: round6(uMean),
    weightedMean: round6(wMean),
    meanShift: round6(wMean - uMean),
    unweightedStd: round6(uStd),
    weightedStd: round6(wStd),
    effectiveSampleSize: round6(nEff),
    effectiveSampleRatio: round6(nEff / n),
    samplingIrregularity: round6(samplingIrregularity),
    cappedGaps,
    caveat: 'Interval-weighted statistics adjust for uneven timestamp spacing; they summarize sampled readings and do not reconstruct unobserved values during gaps.',
  };
}

module.exports = {
  focusOnlineDetect,
  checkFocusPrefixMonotonicity,
  intervalWeightedStatistics,
};
