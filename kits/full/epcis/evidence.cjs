'use strict';

// Opt-in evidence registry and checked-table report (v0.13.0). Nothing here
// runs unless a caller asks: the default validate/trace output is unchanged.
//
// Pattern, reimplemented locally after the verification-layer discipline in
// axionMultiPhysics (BSD-3-Clause; no code copied): each verification case
// names what it was checked against, and the tables the verdict relies on
// get an integrity report of their own instead of only a hash.
//
// A tier label is provenance, not a strength grade. A synthetic fixture can
// pin a local policy exactly, and a standard clause can still be read
// wrongly; the label only says where the expectation came from.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { conformanceCases, EVIDENCE_TIERS, tierCounts, TERMS_DIGEST, UNIT_TABLE_DIGEST } =
  require('./assurance.cjs');
const catalog = require('./cbv/catalog.cjs');
const terms = require('./cbv/terms.json');
const unitTable = require('./cbv/unit-table.json');
const unitConversions = require('./cbv/unit-conversions.json');

const UNIT_CONVERSIONS_DIGEST = 'sha256:' + createHash('sha256')
  .update(fs.readFileSync(path.join(__dirname, 'cbv/unit-conversions.json'), 'utf8').replace(/\r\n/g, '\n'))
  .digest('hex');

const TIER_MEANING = {
  'standard-clause': 'The EPCIS 2.0.1 / CBV 2.0.0 text states the rule.',
  'synthetic-fixture': 'A local profile or policy choice, pinned by a synthetic case.',
  'planted-error': 'One error planted in a scratch copy of the rules; the checks must notice.',
  'external-reference': 'An outside table or registry snapshot decides the expectation.',
};

const EVIDENCE_LIMITS = [
  'A tier label records what a case was checked against; it does not grade how strong the evidence is.',
  'External-reference entries name pinned snapshots. This contract does not fetch them again, so it cannot notice that a source has moved since the pin.',
  'Planted-error and sensor counts are registry entries. The test suite recounts them, so a stale entry fails the build instead of quietly overstating coverage.',
  'Coverage counts cases, not rules: a tier with many cases may still leave a rule unexamined.',
];

// The registry. Counts that can be derived here are derived; counts owned by
// scripts outside the kit are recorded and recounted by test/v130.test.cjs,
// because a scaffolded project ships the kit without those scripts.
function evidenceCoverage() {
  const conformance = conformanceCases();
  const entries = [
    {
      id: 'conformance-suite',
      tier: null, // per case, below
      cases: conformance.length,
      byTier: tierCounts(conformance),
      runsHere: true,
      command: 'epcis contracts conformanceSuite',
    },
    {
      id: 'planted-errors',
      tier: 'planted-error',
      cases: 401,
      kinds: ['rename', 'silence', 'severity', 'compare', 'logic', 'bound', 'negate'],
      files: 7,
      runsHere: false,
      command: 'npm run verify:planted',
    },
    {
      id: 'sensor-benchmark',
      tier: 'synthetic-fixture',
      cases: 18,
      kinds: ['spike', 'excursion', 'normal', 'defrost', 'missing', 'irregular'],
      calibration: 6,
      heldout: 12,
      runsHere: false,
      command: 'npm run benchmark:sensor',
    },
    {
      id: 'standards-snapshots',
      tier: 'external-reference',
      cases: 2,
      checks: ['scripts/verify-standards.py', 'scripts/verify-unit-table.py'],
      runsHere: false,
      command: 'python3 scripts/verify-standards.py',
    },
  ];
  const byTier = Object.fromEntries(EVIDENCE_TIERS.map(tier => [tier, 0]));
  for (const entry of entries) {
    if (entry.byTier) {
      for (const [tier, n] of Object.entries(entry.byTier)) byTier[tier] += n;
    } else {
      byTier[entry.tier] += entry.cases;
    }
  }
  return {
    schema: 'epcis/evidence-coverage/1.0',
    tiers: EVIDENCE_TIERS.map(tier => ({ tier, meaning: TIER_MEANING[tier], cases: byTier[tier] })),
    totalCases: entries.reduce((sum, entry) => sum + entry.cases, 0),
    entries,
    limits: EVIDENCE_LIMITS,
  };
}

// ---------------------------------------------------------------------------
// Checked-table report
// ---------------------------------------------------------------------------

const DIMENSION = /^A-?\d+E-?\d+L-?\d+I-?\d+M-?\d+H-?\d+T-?\d+D-?\d+$/;
const sorted = xs => xs.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function termsReport(findings) {
  const summary = catalog.summary();
  const byTerm = new Map();
  for (const entry of catalog.entries) {
    if (!byTerm.has(entry.term)) byTerm.set(entry.term, []);
    byTerm.get(entry.term).push(entry.group);
    if (!entry.labelKo) findings.push({ table: 'terms', code: 'MissingLabel',
      detail: entry.group + ':' + entry.term + ' has no Korean label' });
    if (!entry.fields.length) findings.push({ table: 'terms', code: 'NoField',
      detail: entry.group + ':' + entry.term + ' names no event field' });
  }
  // The same spelling in two vocabularies is legal CBV, but a reader who
  // greps the table would meet it twice; name it instead of hiding it.
  const sharedSpellings = sorted([...byTerm].filter(([, groups]) => groups.length > 1)
    .map(([term, groups]) => term + ' (' + groups.join(', ') + ')'));
  for (const group of Object.keys(terms)) {
    if (!Object.hasOwn(catalog.GROUPS, group)) {
      findings.push({ table: 'terms', code: 'UnknownGroup', detail: group + ' is not a catalog group' });
    }
  }
  return {
    file: 'cbv/terms.json',
    // The same digest the validation receipt commits to, so this report can
    // be tied to a receipt without trusting either one alone.
    digest: TERMS_DIGEST,
    source: 'GS1 CBV 2.0.0 vocabulary, checked against the GS1 files by scripts/verify-standards.py',
    groups: summary.groups,
    total: summary.total,
    urnPairs: summary.urnPairs,
    addedSince122: summary.addedSince122,
    removedSince122: summary.removedSince122,
    deprecated: summary.deprecated,
    sharedSpellings,
  };
}

function unitTableReport(findings) {
  const measurements = Object.entries(unitTable.measurements);
  const byCode = new Map();
  const byDimension = new Map();
  let pairs = 0;
  if (!unitTable.attribution?.license || !unitTable.attribution?.source) {
    findings.push({ table: 'unitTable', code: 'MissingAttribution',
      detail: 'the unit table names no source or license' });
  }
  for (const [name, entry] of measurements) {
    if (!Array.isArray(entry.codes)) {
      findings.push({ table: 'unitTable', code: 'NoCodes', detail: name + ' lists no unit code' });
      continue;
    }
    if (!DIMENSION.test(entry.dimension)) {
      findings.push({ table: 'unitTable', code: 'DimensionShape',
        detail: name + ' dimension ' + entry.dimension + ' is not an AELIMHTD vector' });
    }
    if (!entry.codes.length) {
      findings.push({ table: 'unitTable', code: 'NoCodes', detail: name + ' lists no unit code' });
    }
    if (new Set(entry.codes).size !== entry.codes.length) {
      findings.push({ table: 'unitTable', code: 'DuplicateCode',
        detail: name + ' repeats a unit code' });
    }
    pairs += entry.codes.length;
    if (!byDimension.has(entry.dimension)) byDimension.set(entry.dimension, []);
    byDimension.get(entry.dimension).push(name);
    for (const code of entry.codes) {
      if (!byCode.has(code)) byCode.set(code, new Map());
      byCode.get(code).set(entry.dimension, name);
    }
  }
  // One code under two dimensions would make the dimension check ambiguous:
  // units.cjs would accept the code for either quantity.
  const dimensionConflicts = sorted([...byCode].filter(([, dims]) => dims.size > 1)
    .map(([code, dims]) => code + ' (' + [...dims.values()].join(', ') + ')'));
  for (const detail of dimensionConflicts) {
    findings.push({ table: 'unitTable', code: 'DimensionConflict', detail });
  }
  // A shared dimension is necessary but not sufficient (energy and torque
  // agree), so these groups are reported, not treated as interchangeable.
  const sharedDimensions = [...byDimension].filter(([, names]) => names.length > 1)
    .map(([dimension, names]) => ({ dimension, measurements: sorted(names) }))
    .sort((a, b) => (a.dimension < b.dimension ? -1 : 1));
  return {
    file: 'cbv/unit-table.json',
    digest: UNIT_TABLE_DIGEST,
    schema: unitTable.schema,
    version: unitTable.version,
    attribution: unitTable.attribution,
    measurements: measurements.length,
    codes: byCode.size,
    pairs,
    dimensionConflicts,
    sharedDimensions,
  };
}

const TABLE_LIMITS = [
  'This report checks the tables against themselves: coverage, duplicates and dimension consistency. It does not fetch GS1 or QUDT again, so a table that drifted from its source still reports clean here.',
  'A matching digest ties this report to the table a validation receipt committed to; it does not show the table is correct.',
  'Measurements that share a dimension vector are not interchangeable. The verdict still needs the reviewed pair.',
];

function unitConversionsReport(findings) {
  const units = unitConversions.units || {};
  const expectedByCode = new Map();
  for (const [name, entry] of Object.entries(unitTable.measurements)) {
    for (const code of entry.codes) {
      if (!expectedByCode.has(code)) expectedByCode.set(code, { dimension: entry.dimension, measurements: new Set() });
      expectedByCode.get(code).measurements.add(name);
    }
  }
  if (!unitConversions.attribution?.license || !Array.isArray(unitConversions.attribution?.sources) ||
      !unitConversions.attribution.sources.length) {
    findings.push({ table: 'unitConversions', code: 'MissingAttribution',
      detail: 'unit-conversions.json names no sources or license' });
  }
  const convCodes = Object.keys(units);
  for (const code of expectedByCode.keys()) {
    if (!Object.hasOwn(units, code)) {
      findings.push({ table: 'unitConversions', code: 'MissingConversionCode', detail: code + ' missing from unit-conversions.json' });
    }
  }
  const affineCodes = [];
  for (const [code, entry] of Object.entries(units)) {
    const expected = expectedByCode.get(code);
    if (!expected) {
      findings.push({ table: 'unitConversions', code: 'ExtraConversionCode', detail: code + ' is not in unit-table.json' });
      continue;
    }
    if (entry.dimension !== expected.dimension) {
      findings.push({ table: 'unitConversions', code: 'DimensionMismatch', detail: code + ' dimension disagrees with unit-table.json' });
    }
    const actualMeas = Array.isArray(entry.measurements) ? sorted(entry.measurements) : [];
    const expectedMeas = sorted([...expected.measurements]);
    if (actualMeas.length !== expectedMeas.length || actualMeas.some((m, idx) => m !== expectedMeas[idx])) {
      findings.push({ table: 'unitConversions', code: 'MeasurementsMismatch', detail: code + ' measurements disagree with unit-table.json' });
    }
    const mult = Number(entry.multiplier);
    const off = Number(entry.offset);
    if (!Number.isFinite(mult) || mult <= 0) {
      findings.push({ table: 'unitConversions', code: 'InvalidMultiplier', detail: code + ' has non-positive or non-finite multiplier' });
    }
    if (!Number.isFinite(off)) {
      findings.push({ table: 'unitConversions', code: 'InvalidOffset', detail: code + ' has non-finite offset' });
    }
    if (entry.affine !== (entry.offset !== '0')) {
      findings.push({ table: 'unitConversions', code: 'AffineFlagMismatch', detail: code + ' affine flag disagrees with offset' });
    }
    if (entry.affine) affineCodes.push(code);
  }
  const depD = unitConversions.deprecatedCodes?.D || [];
  const depX = unitConversions.deprecatedCodes?.X || [];
  const setD = new Set(depD);
  const setX = new Set(depX);
  if (setD.size !== depD.length) {
    findings.push({ table: 'unitConversions', code: 'DuplicateDeprecatedCode', detail: 'deprecatedCodes.D repeats a code' });
  }
  if (setX.size !== depX.length) {
    findings.push({ table: 'unitConversions', code: 'DuplicateDeprecatedCode', detail: 'deprecatedCodes.X repeats a code' });
  }
  for (const code of setD) {
    if (setX.has(code)) {
      findings.push({ table: 'unitConversions', code: 'DeprecatedStatusOverlap', detail: code + ' appears in both deprecatedCodes.D and deprecatedCodes.X' });
    }
  }
  for (const code of [...depD, ...depX]) {
    if (expectedByCode.has(code)) {
      findings.push({ table: 'unitConversions', code: 'DeprecatedOverlap', detail: code + ' appears in both active unit-table and deprecatedCodes' });
    }
  }
  return {
    file: 'cbv/unit-conversions.json',
    digest: UNIT_CONVERSIONS_DIGEST,
    schema: unitConversions.schema,
    version: unitConversions.version,
    attribution: unitConversions.attribution,
    codes: convCodes.length,
    affineCodes: sorted(affineCodes),
    deprecatedD: depD.length,
    deprecatedX: depX.length,
  };
}

function tableReport() {
  const findings = [];
  const report = {
    schema: 'epcis/table-report/1.0',
    terms: termsReport(findings),
    unitTable: unitTableReport(findings),
    unitConversions: unitConversionsReport(findings),
    findings,
    limits: TABLE_LIMITS,
  };
  report.ok = findings.length === 0;
  return report;
}

module.exports = { evidenceCoverage, tableReport, TIER_MEANING, EVIDENCE_LIMITS, TABLE_LIMITS };
