'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  conformanceCases, runConformance, rulesetCommitment, EVIDENCE_TIERS,
} = require('../kits/full/epcis/assurance.cjs');
const { evidenceCoverage, tableReport } = require('../kits/full/epcis/evidence.cjs');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const r7 = require('../kits/full/examples/epcis/r7.json');

function cli(...args) {
  return JSON.parse(execFileSync(process.execPath,
    [path.join(__dirname, '../scripts/epcis.cjs'), ...args], { encoding: 'utf8' }));
}

test('every conformance case names the evidence tier it was checked against', () => {
  const cases = conformanceCases();
  for (const c of cases) assert.ok(EVIDENCE_TIERS.includes(c.evidenceTier), c.id);
  const result = runConformance();
  assert.equal(result.passed, result.cases);
  for (const r of result.results) assert.ok(EVIDENCE_TIERS.includes(r.evidenceTier), r.id);
  const counted = Object.values(result.evidenceTiers).reduce((a, b) => a + b, 0);
  assert.equal(counted, result.cases);
  // Planted errors mutate the rules, not a document, so none live here.
  assert.equal(result.evidenceTiers['planted-error'], 0);
  assert.ok(result.evidenceTiers['standard-clause'] > 0);
  assert.ok(result.evidenceTiers['synthetic-fixture'] > 0);
  assert.ok(result.evidenceTiers['external-reference'] > 0);
});

test('evidence coverage registry recounts against the scripts it names', () => {
  const coverage = evidenceCoverage();
  assert.equal(coverage.schema, 'epcis/evidence-coverage/1.0');
  assert.deepEqual(coverage.tiers.map(t => t.tier), EVIDENCE_TIERS);
  assert.equal(coverage.tiers.reduce((a, t) => a + t.cases, 0), coverage.totalCases);
  assert.equal(coverage.entries.reduce((a, e) => a + e.cases, 0), coverage.totalCases);

  const byId = Object.fromEntries(coverage.entries.map(e => [e.id, e]));
  assert.equal(byId['conformance-suite'].cases, conformanceCases().length);

  const planted = require('../scripts/verify-planted.cjs');
  assert.equal(byId['planted-errors'].cases, planted.allErrors().length);
  assert.deepEqual(byId['planted-errors'].kinds, Object.keys(planted.KINDS));
  assert.equal(byId['planted-errors'].files, planted.FILES.length);

  const sensor = require('../scripts/benchmark-sensor.cjs').benchmark();
  assert.equal(byId['sensor-benchmark'].calibration, sensor.calibrationShipments.length);
  assert.equal(byId['sensor-benchmark'].heldout, sensor.holdoutShipments.length);
  assert.equal(byId['sensor-benchmark'].cases,
    sensor.calibrationShipments.length + sensor.holdoutShipments.length);
  assert.deepEqual(byId['sensor-benchmark'].kinds,
    sensor.calibrationShipments.map(id => id.replace(/-\d+$/, '')));

  for (const check of byId['standards-snapshots'].checks) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', check)), check);
  }
  // The label is provenance, and the output has to say so.
  assert.ok(coverage.limits.some(line => /not grade/.test(line)));
});

test('table report checks both tables and ties its digests to the receipt', () => {
  const report = tableReport();
  assert.equal(report.schema, 'epcis/table-report/1.0');
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);

  const components = rulesetCommitment().components;
  assert.equal(report.terms.digest, components.terms);
  assert.equal(report.unitTable.digest, components.unitTable);

  assert.equal(report.terms.total, 180);
  assert.equal(Object.values(report.terms.groups).reduce((a, b) => a + b, 0), 180);
  assert.deepEqual(report.terms.sharedSpellings, []);
  assert.deepEqual(report.terms.deprecated, ['no_pedigree_match']);

  assert.equal(report.unitTable.measurements, 72);
  assert.equal(report.unitTable.codes, 112);
  assert.equal(report.unitTable.pairs, 127);
  assert.deepEqual(report.unitTable.dimensionConflicts, []);
  assert.match(report.unitTable.attribution.license, /creativecommons\.org\/licenses\/by\/4\.0/);
  // Energy and torque share a dimension vector without being interchangeable.
  const shared = report.unitTable.sharedDimensions.map(g => g.measurements);
  assert.ok(shared.some(names => names.includes('Energy') && names.includes('Torque')));
  assert.ok(report.limits.some(line => /does not fetch GS1 or QUDT/.test(line)));
});

test('evidence contracts run through the CLI and refuse stray options', () => {
  assert.equal(cli('contracts', 'evidenceCoverage').schema, 'epcis/evidence-coverage/1.0');
  const report = cli('contracts', 'tableReport');
  assert.equal(report.schema, 'epcis/table-report/1.0');
  assert.equal(report.ok, true);
  for (const name of ['evidenceCoverage', 'tableReport']) {
    const refused = spawnSync(process.execPath,
      [path.join(__dirname, '../scripts/epcis.cjs'), 'contracts', name, '--file', 'x.json'],
      { encoding: 'utf8' });
    assert.notEqual(refused.status, 0, name);
  }
});

test('the default verdict carries no evidence fields', () => {
  const verdict = review([r7], 'compatible');
  assert.ok(!JSON.stringify(verdict).includes('evidenceTier'));
  // The receipt commitment still names cases the v0.12.1 way, so an old
  // receipt verifies against the same ruleset digest.
  for (const entry of rulesetCommitment().components.conformanceCases) {
    assert.match(entry, /^[^:]+:[A-Za-z]+:(\/.*|null)$/);
  }
});
