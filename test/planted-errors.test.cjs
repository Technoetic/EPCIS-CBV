'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ENGINE, FILES, KINDS, plant, allErrors, verify } = require('../scripts/verify-planted.cjs');
const { run } = require('../scripts/verify-planted.cjs');
const { conformanceCases } = require('../kits/full/epcis/assurance.cjs');

const root = path.resolve(__dirname, '..');

// Load the suite from a scratch copy so that this process keeps its own rules.
function suiteNotices(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-planted-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(root, ENGINE), dir, { recursive: true });
  const real = fs.realpathSync(dir);
  return error => {
    const file = path.join(dir, error.file);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, error.source);
    try {
      for (const key of Object.keys(require.cache)) if (key.startsWith(real)) delete require.cache[key];
      const result = require(path.join(real, 'assurance.cjs')).runConformance();
      return !result.baseValid || result.passed !== result.cases;
    } finally {
      fs.writeFileSync(file, original);
    }
  };
}
const label = e => e.file + ':' + e.line + ' ' + e.kind + ' ' + e.from;

test('the conformance suite notices every rule that is renamed, disabled or changed in severity', t => {
  const notices = suiteNotices(t);
  const renamed = allErrors(['rename']);
  const reported = allErrors(['silence', 'severity'], ['cbv/review.cjs']).filter(e => /\b(?:issue|report)\(|conflict\)/.test(e.text));
  assert.ok(renamed.length >= 39 && reported.length >= 42);
  assert.deepEqual([...renamed, ...reported].filter(e => !notices(e)).map(label), []);
  // Every code has a named case, not just an accidental failure elsewhere.
  const covered = new Set(conformanceCases().map(c => c.expect.code));
  assert.deepEqual([...new Set(renamed.map(e => e.from))].filter(code => !covered.has(code)), []);
});

test('an error the suite cannot see is reported as unseen', t => {
  // Event ordering is outside the suite. If this counted as noticed, the
  // harness would be failing for some other reason.
  const order = allErrors(['bound'], ['profile.cjs']).filter(e => e.text.includes('a.eventID < b.eventID'));
  assert.equal(order.length, 4);
  const notices = suiteNotices(t);
  assert.ok(order.every(e => !notices(e)));
});

test('planting changes one place, skips comments and leaves the checkout alone', () => {
  const source = "// if (a === b) issue('Comment')\nif (a === b && c) issue('Real', x, 'text', !strict);\n";
  const errors = plant(source, 'x.cjs');
  assert.deepEqual(errors.map(e => [e.kind, e.line, e.from]).sort(), [
    ['compare', 2, '==='], ['logic', 2, '&&'], ['rename', 2, 'Real'], ['severity', 2, ', !strict)'], ['silence', 2, 'issue('],
  ]);
  for (const e of errors) assert.ok(e.source.startsWith(source.split('\n')[0]) && e.source !== source);
  const before = FILES.map(f => fs.readFileSync(path.join(root, ENGINE, f), 'utf8'));
  for (const kind of Object.keys(KINDS)) assert.ok(allErrors([kind]).length > 0, kind);
  assert.deepEqual(FILES.map(f => fs.readFileSync(path.join(root, ENGINE, f), 'utf8')), before);
});

test('a check that does not finish is reported with its name and limit, not as a failed check', async () => {
  assert.equal(await run(root, ['-e', 'setInterval(() => {}, 1000)'], 200), 'timeout');
  assert.equal(await run(root, ['-e', 'process.exit(1)']), 'failed');
  assert.equal(await run(root, ['-e', '0']), 'passed');

  // No processes from here on: start answers what a computer of that speed would.
  const limits = [];
  let planted = 0;
  const start = answer => async (dir, args, limit) => {
    const name = args[0] === '-e' ? 'suite' : args[0];
    const changed = fs.readFileSync(path.join(dir, ENGINE, 'cbv/units.cjs'), 'utf8') !== units;
    if (changed) planted++;
    limits.push(limit);
    return answer(name, changed);
  };
  const units = fs.readFileSync(path.join(root, ENGINE, 'cbv/units.cjs'), 'utf8');
  const go = answer => verify({ files: ['cbv/units.cjs'], workers: 2, start: start(answer) });
  await assert.rejects(go(name => name === 'test/v060.test.cjs' ? 'timeout' : 'passed'),
    /^Error: Time limit: test\/v060\.test\.cjs did not finish within 600 s, .*No check failed\./);
  await assert.rejects(go(() => 'timeout'), /^Error: Time limit: the conformance suite did not finish within 600 s/);
  await assert.rejects(go(name => name === 'test/v060.test.cjs' ? 'failed' : 'passed'), /fail before any error is planted: v060$/);
  assert.deepEqual([planted, new Set(limits)], [0, new Set([600000])], 'nothing is planted before the clean run ends');
  const result = await go((name, changed) => changed ? 'timeout' : 'passed');
  assert.equal(result.caught, result.planted);
  assert.equal(limits.at(-1), 60000);
});

test('the full run reports each planted error once and rejects unknown options', async () => {
  const result = await verify({ files: ['cbv/units.cjs'] });
  assert.equal(result.planted, allErrors(undefined, ['cbv/units.cjs']).length);
  assert.equal(result.caught, result.planted);
  assert.deepEqual(result.missed, []);
  const usage = spawnSync(process.execPath, [path.join(root, 'scripts/verify-planted.cjs'), '--kind', 'other'], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage/);
});
