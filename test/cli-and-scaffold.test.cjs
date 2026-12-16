'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scaffoldKit } = require('../lib/scaffold.cjs');
const { estimateCapacity } = require('../lib/capacity.cjs');
const { runCheck, parseOptions, formatCapacity } = require('../scripts/epcis.cjs');
const { installAndPrepare } = require('../scripts/install.cjs');
const { installHost, launchReview } = require('../scripts/install-host.cjs');
const { parseLoopbackDsn } = require('../scripts/verify-postgres.cjs');
const { checkParity } = require('../scripts/check-doc-parity.cjs');

const ROOT = path.resolve(__dirname, '..');

test('scaffoldKit creates PG 17 Full and Lite kits cleanly, guards collisions, and passes post-check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-scaf-'));
  try {
    const full = scaffoldKit({ pluginRoot: ROOT, projectDir: dir, profile: 'full', outSubdir: 'trace-full' });
    assert.ok(full.fileCount >= 25);
    assert.ok(fs.existsSync(full.manifestPath));
    const manifestRel = path.relative(fs.realpathSync.native(dir), full.manifestPath).split(path.sep).join('/');
    for (const guide of ['README.md', 'skills/traceability/SKILL.md']) {
      assert.ok(fs.readFileSync(path.join(ROOT, guide), 'utf8').includes(manifestRel),
        guide + ' must document the actual scaffold manifest location');
    }
    const manifest = JSON.parse(fs.readFileSync(full.manifestPath, 'utf8'));
    assert.equal(manifest.targetPgMajor, 17);
    assert.equal(manifest.profile, 'full');
    assert.equal(manifest.files.length, full.fileCount);

    assert.throws(
      () => scaffoldKit({ pluginRoot: ROOT, projectDir: dir, profile: 'full', outSubdir: 'trace-full', force: false }),
      /Refusing to overwrite \d+ existing file/,
    );

    const forced = scaffoldKit({ pluginRoot: ROOT, projectDir: dir, profile: 'full', outSubdir: 'trace-full', force: true });
    assert.equal(forced.fileCount, full.fileCount);

    const fullCheck = runCheck(full.outDir, { profile: 'full' });
    assert.equal(fullCheck.summary.totalFindings, 0);

    const lite = scaffoldKit({ pluginRoot: ROOT, projectDir: dir, profile: 'lite', outSubdir: 'trace-lite' });
    assert.ok(lite.fileCount >= 9);
    const liteCheck = runCheck(lite.outDir, { profile: 'lite' });
    assert.equal(liteCheck.summary.totalFindings, 0);

    assert.throws(
      () => scaffoldKit({ pluginRoot: ROOT, projectDir: dir, profile: 'full', outSubdir: '../escape' }),
      /inside the project/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scaffold copies the same kit after running local tests, ignoring caches and local files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-clean-'));
  try {
    const pluginRoot = path.join(dir, 'plugin');
    const projectDir = path.join(dir, 'project');
    fs.mkdirSync(projectDir);
    const kit = path.join(pluginRoot, 'kits', 'full');
    for (const rel of ['edge/worker.py', 'edge/__pycache__/data', 'edge/stale.pyc', 'try.log', '.env.local', 'epcis/cli.cjs']) {
      const file = path.join(kit, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture');
    }
    const result = scaffoldKit({ pluginRoot, projectDir });
    assert.deepEqual(result.files.map(f => f.path).sort(), ['traceability/edge/worker.py', 'traceability/epcis/cli.cjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('estimateCapacity handles binary vs decimal headroom, telemetry, and unpartitioned warning', () => {
  const cap = estimateCapacity({ lines: 10, ratePerLineSec: 1, daysPerYear: 300, retentionYears: 15, diskDecimalTb: 7.68 });
  assert.equal(cap.assumptions.unitsPerDay, 864000);
  assert.ok(cap.assumptions.diskBinaryTib < cap.assumptions.diskDecimalTb);
  assert.ok(cap.yearly.receiptsTib > 0 && cap.yearly.receiptsTib < cap.yearly.unpartitionedTib);
  const small = estimateCapacity({ diskDecimalTb: 1 });
  assert.ok(small.hotTier.yearsUntilHotVolumeFull > 0);
  assert.ok(small.hotTier.yearsUntilHotVolumeFull < small.assumptions.hotYears);
  assert.ok(cap.daily.totalGib > 0 && cap.daily.totalGb > cap.daily.totalGib);
  assert.ok(cap.hotTier.year15HotWithUnpartitionedTib > cap.hotTier.windowTotalTib);
  assert.ok(typeof cap.hotTier.warning === 'string' && cap.hotTier.warning.includes('Unpartitioned'));
  assert.ok(formatCapacity(cap).includes('PostgreSQL 17 Traceability Capacity Estimate'));

  const withTel = estimateCapacity({ telemetryDevices: 50 });
  assert.ok(withTel.hotTier.telemetryTib > 0);
  assert.ok(withTel.hotTier.headroomWithTelemetryPct < withTel.hotTier.trueHeadroomPct);

  assert.throws(() => estimateCapacity({ lines: 0 }), /positive number/);
});

test('installHost and installAndPrepare support agy, claude, codex and block self-target', async () => {
  const calls = [];
  const mockRun = async (host, args, opts) => { calls.push({ host, args, opts }); };

  await installHost('agy', { root: ROOT, run: mockRun });
  await installHost('claude', { root: ROOT, run: mockRun });
  await installHost('codex', { root: ROOT, run: mockRun });
  assert.equal(calls.length, 5);
  assert.equal(calls[2].args.at(-1), 'epcis@epcis-local');
  assert.equal(calls[4].args.at(-1), 'epcis@epcis-local');
  assert.deepEqual(calls[0].args.slice(0, 2), ['plugin', 'install']);
  assert.deepEqual(calls[1].args.slice(0, 2), ['plugin', 'marketplace']);
  assert.deepEqual(calls[2].args.slice(0, 2), ['plugin', 'install']);
  assert.deepEqual(calls[3].args.slice(0, 2), ['plugin', 'marketplace']);
  assert.deepEqual(calls[4].args.slice(0, 2), ['plugin', 'add']);

  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-app-'));
  try {
    const launchCalls = [];
    await launchReview('codex', { project: appDir, run: async (h, a, o) => launchCalls.push({ h, a, o }) });
    assert.equal(launchCalls[0].h, 'codex');
    assert.equal(launchCalls[0].a[0], '--cd');
    assert.match(launchCalls[0].a.at(-1), /epcis:traceability/);
    for (const host of ['codex', 'claude', 'agy']) {
      const opts = { project: appDir, skill: 'epcis', run: mockRun };
      await launchReview(host, opts);
      const prompt = calls.at(-1).args.at(-1);
      assert.match(prompt, host === 'agy' ? /epcis/ : /epcis:epcis/);
      assert.doesNotMatch(prompt, /pg-traceability/);
      assert.match(prompt, /offline R7/);
    }
    await assert.rejects(() => launchReview('codex', { project: appDir, skill: 'unknown', run: mockRun }), /Unknown/);

    const prep = await installAndPrepare(
      { host: 'agy', project: appDir, profile: 'lite', scaffold: true, startAgent: false },
      async () => {},
      async () => {},
    );
    assert.equal(prep.scaffolded.profile, 'lite');
    assert.equal(prep.report.summary.totalFindings, 0);

    await assert.rejects(
      () => installAndPrepare({ host: 'agy', project: ROOT }, async () => {}, async () => {}),
      /separate from the target application/,
    );
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('parseLoopbackDsn enforces loopback-only host and no URL-embedded passwords', () => {
  const ok = parseLoopbackDsn('postgresql://postgres@127.0.0.1:5432/postgres');
  assert.equal(ok.host, '127.0.0.1');
  assert.equal(ok.port, 5432);
  assert.equal(ok.database, 'postgres');

  assert.throws(() => parseLoopbackDsn('postgresql://postgres@10.20.30.40:5432/mes'), /non-loopback/);
  assert.throws(() => parseLoopbackDsn('postgresql://postgres@127.0.0.1:5432/db?port=4444'), /plain/);
  assert.throws(() => parseLoopbackDsn('postgresql://postgres@127.0.0.1:5432/host%3Dexample.org'), /plain/);
  assert.throws(() => parseLoopbackDsn('postgresql://postgres:secret@127.0.0.1:5432/mes'), /Do not pass passwords/);
  assert.throws(() => parseLoopbackDsn('http://127.0.0.1:5432/mes'), /postgres:\/\//);
});

test('parseOptions parses known flags and rejects unknown options', () => {
  const parsed = parseOptions(['--project', './a', '--json'], ['--project'], ['--json']);
  assert.equal(parsed['--project'], './a');
  assert.equal(parsed['--json'], true);
  assert.throws(() => parseOptions(['--bogus'], [], []), /Unknown option/);
});

test('checkParity confirms version, manifests, 24 controls, README, SKILL, and SVG safety', () => {
  const parity = checkParity();
  assert.equal(parity.ok, true, JSON.stringify(parity.errors, null, 2));
  assert.equal(parity.controls, 24);
  assert.equal(parity.categories, 6);
});

test('disposable fixtures ignore ambient database routing and accept an explicit fixture password', () => {
  const { fixtureEnvironment } = require('../scripts/verify-postgres.cjs');
  const before = process.env.PGHOSTADDR;
  try {
    process.env.PGHOSTADDR = '192.0.2.1';
    const env = fixtureEnvironment({ PGPASSWORD: 'fixture' });
    assert.equal(env.PGHOSTADDR, undefined);
    assert.equal(env.PGPASSWORD, 'fixture');
    assert.equal(env.PGCLIENTENCODING, 'UTF8');
  } finally {
    if (before === undefined) delete process.env.PGHOSTADDR;
    else process.env.PGHOSTADDR = before;
  }
});
