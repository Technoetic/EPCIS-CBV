'use strict';

// Rules about the repository itself: the CI, the tests and what may be published.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { writtenChecks, compareLive } = require('../scripts/check-doc-parity.cjs');
const { readJob } = require('../scripts/release.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const jobsOf = text => Object.fromEntries(text.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/)
  .map(part => [/^ {2}([\w-]+):/m.exec(part)[1], part]));

test('the one required check waits for every other job and accepts only success', () => {
  const jobs = jobsOf(read('.github/workflows/verify.yml'));
  const { 'all-passed': last, ...others } = jobs;
  assert.ok(Object.keys(others).length >= 3);
  assert.match(last, /\n    if: always\(\)\n/);
  const needs = /\n    needs: \[(.+)\]\n/.exec(last)[1].split(', ');
  assert.deepEqual(needs.sort(), Object.keys(others).sort());
  assert.match(last, /RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/);
  assert.match(last, /for result in \$RESULTS; do test "\$result" = success; done/);
  for (const [name, job] of Object.entries(others)) assert.doesNotMatch(job, /continue-on-error/, name);
});

test('CI runs the checks exactly as written, and no step can be skipped or ignored', () => {
  const text = read('.github/workflows/verify.yml');
  assert.doesNotMatch(text, /^(?:env|defaults):/m);
  const jobs = Object.fromEntries(Object.keys(jobsOf(text)).map(name => [name, readJob(text, name)]));
  for (const [name, { steps, ...job }] of Object.entries(jobs)) {
    assert.ok(steps.length, name);
    for (const key of ['defaults', 'env']) assert.ok(!Object.hasOwn(job, key), `${name}: ${key}`);
    if (name !== 'all-passed') assert.ok(!Object.hasOwn(job, 'if'), name);
    // Not among the known keys: if, continue-on-error, shell, working-directory.
    for (const step of steps) assert.deepEqual(Object.keys(step).filter(key => !['name', 'uses', 'with', 'env', 'run'].includes(key)), [], `${name}: ${step.name}`);
  }
  const has = (name, run) => assert.equal(jobs[name].steps.filter(step => step.run === run).length, 1, `${name}: ${run}`);
  has('unit-and-parity', 'npm test');
  has('unit-and-parity', 'npm run parity');
  has('unit-and-parity', 'python3 -m unittest discover -s test -v');
  for (const kit of ['full', 'lite']) has('unit-and-parity', `node scripts/epcis.cjs check --project kits/${kit} --profile ${kit} --fail-on-finding`);
  has('platforms', 'npm test');
  has('platforms', 'python -m unittest discover -s test -v');
  // The last two steps of the live job: all scenarios run, and their report is compared with the written ones.
  const [live, compare] = jobs['postgres-17-live'].steps.slice(-2);
  assert.match(live.run, /^\|\nnode scripts\/verify-postgres\.cjs \\\n(?:--[^\n;&|<>]+ \\\n)+--json > "\$RUNNER_TEMP\/live\.json"$/);
  assert.match(live.run, /\n--profile both \\\n/);
  assert.equal(compare.run, 'node scripts/check-doc-parity.cjs --live "$RUNNER_TEMP/live.json"');
});

test('the tests run on three systems with the lowest supported Node.js', () => {
  const { platforms } = jobsOf(read('.github/workflows/verify.yml'));
  for (const system of ['ubuntu', 'windows', 'macos']) assert.ok(platforms.includes(system + '-latest'));
  const lowest = require('../package.json').engines.node.replace('>=', '');
  assert.ok(platforms.includes('node: ["' + lowest + '", '), 'the lowest version of package.json is not tested');
});

test('a live PostgreSQL run that leaves out a written check fails', t => {
  const written = writtenChecks();
  assert.ok(written.length > 40 && new Set(written).size === written.length);
  const report = names => ({ profiles: ['full', 'lite'].map(profile => ({ profile, checks: names.filter(n => n.startsWith(profile)) })) });
  assert.deepEqual(compareLive(report(written)), { written: written.length, ran: written.length, notRun: [], unknown: [] });
  assert.deepEqual(compareLive(report(written.slice(1))).notRun, [written[0]]);
  assert.deepEqual(compareLive(report([...written, 'lite.99_new', written[0]])).unknown.sort(), ['lite.99_new', written[0]].sort());
  assert.deepEqual(compareLive({}).notRun, written);

  // The command the workflow runs, on a complete, a short and an empty report.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [names, status] of [[written, 0], [written.slice(1), 1], [[], 1]]) {
    const file = path.join(dir, names.length + '.json');
    fs.writeFileSync(file, JSON.stringify(report(names)));
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-doc-parity.cjs'), '--live', file], { encoding: 'utf8' });
    assert.equal(run.status, status, run.stderr);
    if (status) assert.ok(run.stderr.includes('written but did not run: ' + written[0]));
  }
});
