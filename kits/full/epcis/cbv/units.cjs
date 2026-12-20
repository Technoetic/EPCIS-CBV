'use strict';

// Locally reviewed CBV 2.0 pairs and QUDT dimension vectors. See
// docs/cbv.md and scripts/verify-unit-table.py for the pinned inputs.
// A shared dimension is necessary but insufficient (e.g. energy/torque).
const { version, measurements } = require('./unit-table.json');
const dimensions = new Map();
for (const { dimension, codes } of Object.values(measurements)) {
  for (const code of codes) {
    if (!dimensions.has(code)) dimensions.set(code, new Set());
    dimensions.get(code).add(dimension);
  }
}

function unitDecision(type, code) {
  const entry = Object.hasOwn(measurements, type) && measurements[type];
  if (!entry) return 'unverified';
  if (entry.codes.includes(code)) return 'matched';
  const known = dimensions.get(code);
  if (known && !known.has(entry.dimension)) return 'conflicts';
  return 'unverified';
}

module.exports = { unitDecision, version };
