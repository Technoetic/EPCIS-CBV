#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { checkFocusPrefixMonotonicity } = require('../kits/full/epcis/sensor-focus.cjs');
const { canonicalJson } = require('../kits/full/epcis/dte.cjs');
const { readJSON } = require('../kits/full/epcis/input.cjs');

const template = readJSON(path.join(__dirname, '../kits/full/examples/epcis/cold-chain.json'));
const baseEvent = template.epcisBody.eventList[0];
const epoch = Date.UTC(2026, 0, 1);
const minute = 60_000;
const median = xs => {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const rounded = n => Number(n.toFixed(4));
const ratio = (n, d) => d ? rounded(n / d) : null;
const overlap = (a, b) => a.start <= b.end && b.start <= a.end;
const iso = t => new Date(epoch + t * minute).toISOString();
const at = t => (Date.parse(t) - epoch) / minute;
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

function synthetic(kind, seed) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const size = 36;
  const positive = kind === 'spike' || kind === 'excursion';
  const start = 15 + seed % 4;
  const end = kind === 'excursion' ? start + 6 : start;
  const points = [];
  for (let i = 0, t = 0; i < size; i++) {
    const varied = kind === 'irregular' ? 6 + Math.floor(next() * 9) : 10;
    t += varied + (kind === 'missing' && i === 18 ? 60 : 0);
    const defrost = kind === 'defrost' && i % 12 >= 7 && i % 12 <= 9 ? 2.3 : 0;
    const shift = positive && i >= start && i <= end ? 4.2 : 0;
    points.push({ t, value: rounded(4 + .15 * Math.sin(i + seed) + (next() - .5) * .4 + defrost + shift) });
  }
  return {
    id: kind + '-' + seed,
    kind, points,
    labels: positive ? [{ start: points[start].t, end: points[end].t }] : [],
  };
}

const cases = ['spike', 'excursion', 'normal', 'defrost', 'missing', 'irregular'];
const calibration = cases.map((kind, i) => synthetic(kind, 11 + i));
const heldout = cases.flatMap((kind, i) => [synthetic(kind, 31 + i), synthetic(kind, 61 + i)]);

function toDocument(points) {
  return {
    ...template,
    epcisBody: { eventList: points.map(({ t, value }, i) => ({
      ...baseEvent,
      eventID: 'urn:uuid:366e86a1-de8c-42f8-8000-' + String(i + 1).padStart(12, '0'),
      eventTime: iso(t),
      eventTimeZoneOffset: '+00:00',
      sensorElementList: [{
        sensorMetadata: { deviceID: 'https://id.gs1.org/8004/4012345SENSOR991', time: iso(t) },
        sensorReport: [{ type: 'Temperature', value, uom: 'CEL' }],
      }],
    })) },
  };
}

function knn(points, threshold, excludeOverlappingNeighbors, extra = {}) {
  if (!points.length) return { alerts: [], scored: false, timeGaps: 0, unscoredReason: 'insufficient' };
  const result = sensorTraceAnomaly([toDocument(points)], { threshold, excludeOverlappingNeighbors, ...extra });
  return {
    alerts: result.anomalies.filter(x => x.reason === 'KNN_DISTANCE')
      .map(x => ({ start: at(x.interval.start), end: at(x.interval.end) })),
    scored: !result.insufficient,
    timeGaps: result.anomalies.filter(x => x.reason === 'TIME_GAP').length,
    unscoredReason: result.insufficient ? (result.series[0]?.status ?? 'insufficient') : null,
    ...(extra.scoreAxes ? { scoreAxes: result.scoreAxes ?? null } : {}),
  };
}

function mad(points, threshold) {
  const alerts = [];
  let active = null;
  const window = 8;
  for (let i = window; i < points.length; i++) {
    const history = points.slice(i - window, i).map(x => x.value);
    const center = median(history);
    const spread = 1.4826 * median(history.map(v => Math.abs(v - center)));
    const { t, value } = points[i];
    if (Math.abs(value - center) >= threshold * Math.max(.10, spread)) {
      if (active) active.end = t;
      else { active = { start: t, end: t }; alerts.push(active); }
    } else active = null;
  }
  return { alerts, scored: points.length > window, timeGaps: null,
    unscoredReason: points.length > window ? null : 'insufficient' };
}

function focusOnline(points, threshold) {
  if (!points.length) return { alerts: [], scored: false, timeGaps: 0, unscoredReason: 'insufficient' };
  const result = sensorTraceAnomaly([toDocument(points)], { method: 'focus-online', threshold });
  return {
    alerts: result.anomalies.filter(x => x.reason === 'FOCUS_CHANGEPOINT')
      .map(x => ({ start: at(x.interval.start), end: at(x.interval.end) })),
    scored: !result.insufficient,
    timeGaps: result.anomalies.filter(x => x.reason === 'TIME_GAP').length,
    unscoredReason: result.insufficient ? (result.series[0]?.status ?? 'insufficient') : null,
  };
}

const methods = {
  'knn-current-default': { thresholds: [2.5], run: (p, t) => knn(p, t, false) },
  'knn-current-tuned': { thresholds: [1.75, 2, 2.5, 3, 3.5, 4], run: (p, t) => knn(p, t, false) },
  'knn-no-overlap': { thresholds: [1.75, 2, 2.5, 3, 3.5, 4], run: (p, t) => knn(p, t, true) },
  'rolling-median-mad': { thresholds: [2, 2.5, 3, 3.5, 4, 5], run: mad },
  // Prefix-monotonic online Gaussian-FOCuS changepoint detector (v0.14.0).
  'focus-online': { thresholds: [10, 15, 25, 40, 60, 100], run: focusOnline },
  // Report-only two-axis (score + z) comparison; same threshold and alerts as
  // knn-current-default. It never changes threshold selection for other methods.
  'knn-score-z': { thresholds: [2.5], reportOnly: true, run: (p, t) => knn(p, t, false, { scoreAxes: true }) },
};

function replay(fixture, run, threshold) {
  const seenAt = new Array(fixture.labels.length).fill(null);
  for (let i = 0; i < fixture.points.length && seenAt.includes(null); i++) {
    const now = fixture.points[i].t;
    const result = run(fixture.points.slice(0, i + 1), threshold);
    fixture.labels.forEach((label, j) => {
      if (seenAt[j] === null && now >= label.start && result.alerts.some(a => overlap(a, label))) {
        seenAt[j] = now;
      }
    });
  }
  return fixture.labels.map((label, i) => ({
    label, firstAlertAtMinute: seenAt[i],
    delayMinutes: seenAt[i] === null ? null : seenAt[i] - label.start,
    detectedByEnd: seenAt[i] !== null && seenAt[i] <= label.end,
  }));
}

function evaluate(fixtures, run, threshold, withReplay = false) {
  let labelCount = 0, caught = 0, falseAlerts = 0, alertCount = 0, scoredShipments = 0;
  let scoreableLabels = 0, scoreableCaught = 0, scoreableFalseAlerts = 0, scoreableAlertCount = 0;
  let timeGapWarnings = 0, unscoredShipments = 0, insufficientShipments = 0;
  let nonTargetShipments = 0, nonTargetFalseAlerts = 0;
  const detections = [];
  const byShipment = fixtures.map(f => {
    const result = run(f.points, threshold);
    const localCaught = f.labels.filter(l => result.alerts.some(a => overlap(a, l))).length;
    const localFalse = result.alerts.filter(a => !f.labels.some(l => overlap(a, l))).length;
    const unscoredReason = result.scored ? null : (result.unscoredReason ?? 'insufficient');
    labelCount += f.labels.length;
    caught += localCaught;
    falseAlerts += localFalse;
    alertCount += result.alerts.length;
    scoredShipments += Number(result.scored);
    timeGapWarnings += result.timeGaps || 0;
    if (!result.scored) {
      unscoredShipments++;
      if (unscoredReason === 'insufficient') insufficientShipments++;
    } else {
      scoreableLabels += f.labels.length;
      scoreableCaught += localCaught;
      scoreableFalseAlerts += localFalse;
      scoreableAlertCount += result.alerts.length;
    }
    if (!f.labels.length) {
      nonTargetShipments++;
      nonTargetFalseAlerts += localFalse;
    }
    const replayResult = withReplay ? replay(f, run, threshold) : undefined;
    if (replayResult) detections.push(...replayResult);
    return {
      id: f.id, kind: f.kind, scored: result.scored, timeGapWarnings: result.timeGaps,
      unscoredReason,
      class: !result.scored ? 'data_gap' : (f.labels.length ? 'deviation' : 'none'),
      labelCount: f.labels.length, caught: localCaught, falseAlerts: localFalse,
      ...(withReplay ? { replay: replayResult } : {}),
    };
  });
  const delays = detections.map(x => x.delayMinutes).filter(n => n !== null);
  return {
    shipments: fixtures.length, scoredShipments, labelCount, caught, falseAlerts, alertCount,
    intervalRecall: ratio(caught, labelCount),
    alertOverlapPrecision: ratio(alertCount - falseAlerts, alertCount),
    falseAlertsPerShipment: ratio(falseAlerts, fixtures.length),
    ...(withReplay ? {
      replay: {
        detected: delays.length, detectedByEnd: detections.filter(x => x.detectedByEnd).length,
        missed: detections.length - delays.length,
        medianDetectionDelayMinutes: median(delays),
      },
    } : {}),
    // Hydra-style hygiene split: data gaps (missing/infra) are not deviations.
    hygiene: {
      missingData: { timeGapWarnings, unscoredShipments, insufficientShipments },
      deviation: { labels: labelCount, caught, missed: labelCount - caught },
      nonTarget: { shipments: nonTargetShipments, falseAlerts: nonTargetFalseAlerts },
    },
    // Error-as-zero keeps every shipment and label in the denominator; the
    // scoreable view excludes unscored shipments from both denominators.
    errorAsZero: {
      intervalRecall: ratio(caught, labelCount),
      alertOverlapPrecision: ratio(alertCount - falseAlerts, alertCount),
      falseAlertsPerShipment: ratio(falseAlerts, fixtures.length),
      denominatorLabels: labelCount, denominatorShipments: fixtures.length,
    },
    scoreable: {
      intervalRecall: ratio(scoreableCaught, scoreableLabels),
      alertOverlapPrecision: ratio(scoreableAlertCount - scoreableFalseAlerts, scoreableAlertCount),
      falseAlertsPerShipment: ratio(scoreableFalseAlerts, scoredShipments),
      denominatorLabels: scoreableLabels, denominatorShipments: scoredShipments,
    },
    byShipment,
  };
}

function choose(fixtures, method) {
  return method.thresholds.map(threshold => {
    const m = evaluate(fixtures, method.run, threshold);
    const r = m.intervalRecall || 0;
    const p = m.alertOverlapPrecision || 0;
    return { threshold, f1: p + r ? 2 * p * r / (p + r) : 0, m };
  }).sort((a, b) => b.f1 - a.f1 || a.m.falseAlerts - b.m.falseAlerts || a.threshold - b.threshold)[0];
}

function readExternal(file) {
  const input = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(Array.isArray(input) && input.length > 0 && input.length <= 12, 'external input must contain 1–12 fixtures');
  const used = new Set();
  return input.map(f => {
    assert(f && typeof f.id === 'string' && f.id.length > 0 && !used.has(f.id), 'fixture id must be nonempty and unique');
    used.add(f.id);
    assert(Array.isArray(f.points) && f.points.length >= 2 && f.points.length <= 96, 'fixture needs 2–96 points');
    assert(Array.isArray(f.labels) && f.labels.length <= 32, 'fixture needs a label array of at most 32 intervals');
    const points = f.points.map((p, i) => {
      assert(p && Number.isSafeInteger(p.t) && p.t >= 0 && p.t <= 52560000 &&
        Number.isFinite(p.value) && Math.abs(p.value) <= 1e9 && (!i || p.t > f.points[i - 1].t),
      'time must be strictly increasing integer minutes; values must be finite and bounded');
      return { t: p.t, value: p.value };
    });
    const labels = f.labels.map((l, i) => {
      assert(l && Number.isSafeInteger(l.start) && Number.isSafeInteger(l.end) &&
        points[0].t <= l.start && l.start <= l.end && l.end <= points.at(-1).t &&
        (!i || f.labels[i - 1].end < l.start), 'labels must be ordered, disjoint and within observed time');
      return { start: l.start, end: l.end };
    });
    return { id: f.id, kind: 'external', points, labels };
  });
}

// ---------------------------------------------------------------------------
// Leakage / contamination audit for external labeled.json fixtures
// ---------------------------------------------------------------------------

function pointsFingerprint(points) {
  return sha256(canonicalJson(points.map(p => ({ t: p.t, value: rounded(p.value) }))));
}
function labelFingerprint(labels) {
  return sha256(canonicalJson(labels.map(l => ({ start: l.start, end: l.end }))));
}
function windowFingerprints(points, size = 8) {
  const out = new Set();
  if (points.length < size) return out;
  const norm = points.map(p => ({ t: p.t, value: rounded(p.value) }));
  for (let i = 0; i + size <= points.length; i++) out.add(sha256(canonicalJson(norm.slice(i, i + size))));
  return out;
}

function leakageAudit(external, methodEntryByName) {
  const synthetic = [...calibration, ...heldout];
  const synInfo = synthetic.map(f => ({ id: f.id, series: pointsFingerprint(f.points),
    label: labelFingerprint(f.labels), windows: windowFingerprints(f.points) }));
  const extInfo = external.map(f => ({ id: f.id, series: pointsFingerprint(f.points),
    label: labelFingerprint(f.labels), windows: windowFingerprints(f.points) }));
  const matches = [];
  const flagged = new Set();
  const byFlag = {};
  const addMatch = (fixture, flag, against) => {
    matches.push({ fixture, flag, against });
    flagged.add(fixture);
    byFlag[flag] = (byFlag[flag] || 0) + 1;
  };
  for (let i = 0; i < extInfo.length; i++) {
    const e = extInfo[i];
    const synDup = synInfo.find(s => s.series === e.series);
    if (synDup) addMatch(e.id, 'EXACT_DUPLICATE_SYNTHETIC', synDup.id);
    else {
      const synWin = synInfo.find(s => [...e.windows].some(w => s.windows.has(w)));
      if (synWin) addMatch(e.id, 'PREFIX_OVERLAP_SYNTHETIC', synWin.id);
    }
    const extDup = extInfo.slice(0, i).find(o => o.series === e.series);
    if (extDup) addMatch(e.id, 'DUPLICATE_EXTERNAL', extDup.id);
    else if (!synDup) {
      const extWin = extInfo.slice(0, i).find(o => [...e.windows].some(w => o.windows.has(w)));
      if (extWin) addMatch(e.id, 'SHARED_WINDOW_BETWEEN_FIXTURES', extWin.id);
    }
  }
  const cleanFor = (run, threshold) => {
    let caught = 0, falseAlerts = 0, alertCount = 0, labelCount = 0;
    for (const f of external) {
      labelCount += f.labels.length;
      if (flagged.has(f.id)) continue; // kept in denominator, scored zero
      const result = run(f.points, threshold);
      caught += f.labels.filter(l => result.alerts.some(a => overlap(a, l))).length;
      const localFalse = result.alerts.filter(a => !f.labels.some(l => overlap(a, l))).length;
      falseAlerts += localFalse;
      alertCount += result.alerts.length;
    }
    return {
      intervalRecall: ratio(caught, labelCount),
      alertOverlapPrecision: ratio(alertCount - falseAlerts, alertCount),
      falseAlertsPerShipment: ratio(falseAlerts, external.length),
      denominatorFixtures: external.length, denominatorLabels: labelCount,
    };
  };
  const cleanByMethod = {};
  for (const [name, entry] of Object.entries(methodEntryByName)) {
    cleanByMethod[name] = cleanFor(entry.run, entry.threshold);
  }
  const clean = cleanByMethod['knn-current-default'] ?? cleanByMethod[Object.keys(cleanByMethod)[0]] ?? null;
  return {
    schema: 'epcis/sensor-leakage-audit/1.0',
    externalFixtures: external.length,
    flaggedFixtures: flagged.size,
    flaggedRate: ratio(flagged.size, external.length),
    byFlag, matches, clean, cleanByMethod,
    note: 'Deterministic hygiene signal, not a security boundary; changing one value evades it. Flagged fixtures remain in denominators and score zero in clean metrics.',
  };
}

// ---------------------------------------------------------------------------
// Two-axis (score + z) observation block (via-align pattern, report only)
// ---------------------------------------------------------------------------

function scoreAxesObservation(external) {
  let calibrationSamples = 0, excludedCrossGap = 0;
  const buckets = new Set();
  for (const f of calibration) {
    const r = sensorTraceAnomaly([toDocument(f.points)], { threshold: 2.5, scoreAxes: true });
    for (const row of r.series) {
      excludedCrossGap += row.gapAudit?.excludedCrossGap || 0;
      for (const { axes } of row.segments || [row]) {
        if (!axes?.scoredWindows) continue;
        calibrationSamples += axes.scoredWindows;
        buckets.add(axes.L);
      }
    }
  }
  let disagreementCases = 0, compared = 0, fixtures = 0;
  for (const f of [...heldout, ...external]) {
    const r = sensorTraceAnomaly([toDocument(f.points)], { threshold: 2.5, scoreAxes: true });
    fixtures++;
    if (r.scoreAxes?.disagreement) disagreementCases++;
    compared += r.scoreAxes?.compared || 0;
  }
  return {
    schema: 'epcis/sensor-score-axes-observation/1.0',
    method: 'knn-score-z', threshold: 2.5, fixtures,
    disagreementCases, compared,
    calibrationSamples, excludedCrossGap, lengthBuckets: buckets.size,
    calibrated: false, uncalibrated: true,
    note: 'Length buckets summarize the calibration set. Each fixture is evaluated independently without pooling calibration windows from other shipments.',
  };
}

// ---------------------------------------------------------------------------
// Truncation non-monotonicity sweep (observation only, not a gate)
// ---------------------------------------------------------------------------

function alertIntervals(points, options) {
  const r = sensorTraceAnomaly([toDocument(points)], options);
  return r.anomalies.filter(x => x.reason === 'KNN_DISTANCE')
    .map(x => at(x.interval.start) + ':' + at(x.interval.end)).sort();
}

function truncationMonotonicity(external) {
  const fixtures = [...heldout, ...external];
  const counts = { checks: 0, nonMonotone: 0, byParameter: {} };
  const cases = [];
  const record = (fixture, parameter, from, to, before, after) => {
    counts.checks++;
    if (!counts.byParameter[parameter]) counts.byParameter[parameter] = { checks: 0, nonMonotone: 0 };
    counts.byParameter[parameter].checks++;
    const beforeSet = new Set(before);
    const added = after.filter(x => !beforeSet.has(x));
    const afterSet = new Set(after);
    const removed = before.filter(x => !afterSet.has(x));
    if (!added.length && !removed.length) return;
    // Non-monotone: a narrower configuration introduces an alert interval that
    // the wider configuration did not have (for example because the median
    // normalization changes with the call scope).
    if (!added.length) return;
    counts.nonMonotone++;
    counts.byParameter[parameter].nonMonotone++;
    if (cases.length < 200) cases.push({ fixture, parameter, from, to,
      before: before.length, after: after.length,
      added: added.slice(0, 8), removed: removed.slice(0, 8) });
  };
  for (const f of fixtures) {
    const full = f.points;
    const fullAlerts = alertIntervals(full, {});
    const lengths = [full.length, 48, 32, 24, 16]
      .filter((L, i, arr) => L <= full.length && L >= 4 && (i === 0 || L < arr[i - 1]));
    let prev = { L: full.length, alerts: fullAlerts };
    for (const L of lengths.slice(1)) {
      const cur = alertIntervals(full.slice(0, L), {});
      record(f.id, 'prefixLength', prev.L, L, prev.alerts, cur);
      prev = { L, alerts: cur };
    }
    const byK = [1, 2, 3].map(k => ({ k, alerts: alertIntervals(full, { k }) }));
    for (let i = 1; i < byK.length; i++) {
      record(f.id, 'k', byK[i - 1].k, byK[i].k, byK[i - 1].alerts, byK[i].alerts);
    }
    const byWindow = [2, 3, 4].map(w => ({ w, alerts: alertIntervals(full, { windowSize: w }) }));
    for (let i = 1; i < byWindow.length; i++) {
      record(f.id, 'windowSize', byWindow[i - 1].w, byWindow[i].w, byWindow[i - 1].alerts, byWindow[i].alerts);
    }
    record(f.id, 'step', 1, 2, alertIntervals(full, { step: 1 }), alertIntervals(full, { step: 2 }));
    record(f.id, 'excludeOverlappingNeighbors', false, true,
      alertIntervals(full, { excludeOverlappingNeighbors: false }),
      alertIntervals(full, { excludeOverlappingNeighbors: true }));
  }
  return {
    schema: 'epcis/sensor-truncation-monotonicity/1.0',
    sweep: { k: [1, 2, 3], windowSize: [2, 3, 4], step: [1, 2],
      prefixLengths: ['full', 48, 32, 24, 16], excludeOverlappingNeighbors: [false, true] },
    counts, nonMonotoneCases: cases,
    note: 'Observation only. Median normalization depends on the call scope (window, root, k, step), so a partial window is not a prefix of the full-window result. Default detection values are unchanged.',
  };
}

function focusPrefixMonotonicity(external, threshold) {
  const fixtures = [...heldout, ...external];
  let checks = 0, violations = 0;
  for (const f of fixtures) {
    const r = checkFocusPrefixMonotonicity(f.points, { threshold });
    checks += r.checks;
    violations += r.violations;
  }
  return {
    schema: 'epcis/sensor-focus-prefix-monotonicity/1.0',
    method: 'focus-online',
    threshold,
    fixtures: fixtures.length,
    prefixChecks: checks,
    violations,
    monotonic: violations === 0,
    note: 'Point-level causal prefix check across every prefix 1..N-1 of each fixture: focus-online never retroactively adds or revokes an earlier alert when future points arrive.',
  };
}

function benchmark(external = []) {
  const entries = Object.entries(methods);
  const built = {};
  for (const [name, method] of entries) {
    const best = choose(calibration, method);
    built[name] = { run: method.run, threshold: best.threshold, value: {
      threshold: best.threshold,
      calibration: best.m,
      syntheticHoldout: evaluate(heldout, method.run, best.threshold, true),
      ...(external.length ? { externalHoldout: evaluate(external, method.run, best.threshold, true) } : {}),
    } };
  }
  const result = {
    schema: 'epcis/sensor-benchmark/1.0',
    units: { time: 'minutes', syntheticTemperature: 'CEL' },
    calibrationShipments: calibration.map(f => f.id),
    holdoutShipments: heldout.map(f => f.id),
    note: 'Relative anomaly alerts are not physical product or regulatory determinations.',
    methods: Object.fromEntries(entries.map(([name]) => [name, built[name].value])),
  };
  if (external.length) {
    result.leakageAudit = leakageAudit(external, Object.fromEntries(entries.map(([name]) =>
      [name, { run: built[name].run, threshold: built[name].threshold }])));
  }
  result.scoreAxes = scoreAxesObservation(external);
  result.truncationMonotonicity = truncationMonotonicity(external);
  result.focusPrefixMonotonicity = focusPrefixMonotonicity(external, built['focus-online'].threshold);
  return result;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--help') {
      console.log('Usage: npm run benchmark:sensor -- [--input labeled-fixtures.json]');
    } else {
      assert(args.length === 0 || (args.length === 2 && args[0] === '--input'), 'expected no arguments or --input FILE');
      console.log(JSON.stringify(benchmark(args.length ? readExternal(args[1]) : []), null, 2));
    }
  } catch (error) {
    console.error('benchmark-sensor: ' + error.message);
    process.exitCode = 1;
  }
}
module.exports = { benchmark, evaluate, knn, mad, focusOnline, readExternal, replay, synthetic, toDocument,
  leakageAudit, truncationMonotonicity, focusPrefixMonotonicity, scoreAxesObservation };
