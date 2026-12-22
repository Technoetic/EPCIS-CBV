'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ENGINE, FILES, KINDS, plant, allErrors, verify } = require('../scripts/verify-planted.cjs');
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

test('the full run reports each planted error once and rejects unknown options', async () => {
  const result = await verify({ files: ['cbv/units.cjs'] });
  assert.equal(result.planted, allErrors(undefined, ['cbv/units.cjs']).length);
  assert.equal(result.caught, result.planted);
  assert.deepEqual(result.missed, []);
  const usage = spawnSync(process.execPath, [path.join(root, 'scripts/verify-planted.cjs'), '--kind', 'other'], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage/);
});
