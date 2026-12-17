#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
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

function knn(points, threshold, excludeOverlappingNeighbors) {
  if (!points.length) return { alerts: [], scored: false, timeGaps: 0 };
  const result = sensorTraceAnomaly([toDocument(points)], { threshold, excludeOverlappingNeighbors });
  return {
    alerts: result.anomalies.filter(x => x.reason === 'KNN_DISTANCE')
      .map(x => ({ start: at(x.interval.start), end: at(x.interval.end) })),
    scored: !result.insufficient,
    timeGaps: result.anomalies.filter(x => x.reason === 'TIME_GAP').length,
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
  return { alerts, scored: points.length > window, timeGaps: null };
}

const methods = {
  'knn-current-default': { thresholds: [2.5], run: (p, t) => knn(p, t, false) },
  'knn-current-tuned': { thresholds: [1.75, 2, 2.5, 3, 3.5, 4], run: (p, t) => knn(p, t, false) },
  'knn-no-overlap': { thresholds: [1.75, 2, 2.5, 3, 3.5, 4], run: (p, t) => knn(p, t, true) },
  'rolling-median-mad': { thresholds: [2, 2.5, 3, 3.5, 4, 5], run: mad },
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
  const detections = [];
  const byShipment = fixtures.map(f => {
    const result = run(f.points, threshold);
    const localCaught = f.labels.filter(l => result.alerts.some(a => overlap(a, l))).length;
    const localFalse = result.alerts.filter(a => !f.labels.some(l => overlap(a, l))).length;
    labelCount += f.labels.length;
    caught += localCaught;
    falseAlerts += localFalse;
    alertCount += result.alerts.length;
    scoredShipments += Number(result.scored);
    const replayResult = withReplay ? replay(f, run, threshold) : undefined;
    if (replayResult) detections.push(...replayResult);
    return {
      id: f.id, kind: f.kind, scored: result.scored, timeGapWarnings: result.timeGaps,
      labelCount: f.labels.length, caught: localCaught, falseAlerts: localFalse, ...(withReplay ? { replay: replayResult } : {}),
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

function benchmark(external = []) {
  return {
    schema: 'epcis/sensor-benchmark/1.0',
    units: { time: 'minutes', syntheticTemperature: 'CEL' },
    calibrationShipments: calibration.map(f => f.id),
    holdoutShipments: heldout.map(f => f.id),
    note: 'Relative anomaly alerts are not physical product or regulatory determinations.',
    methods: Object.fromEntries(Object.entries(methods).map(([name, method]) => {
      const best = choose(calibration, method);
      return [name, {
        threshold: best.threshold,
        calibration: best.m,
        syntheticHoldout: evaluate(heldout, method.run, best.threshold, true),
        ...(external.length ? { externalHoldout: evaluate(external, method.run, best.threshold, true) } : {}),
      }];
    })),
  };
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
module.exports = { benchmark, evaluate, knn, mad, readExternal, replay, synthetic, toDocument };
