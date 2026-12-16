'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { launchReview } = require('../scripts/install-host.cjs');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const cli = path.join(root, pkg.bin.epcis);
const legacy = path.join(root, 'scripts/pg-trace.cjs');
function run(file, args) {
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: path.dirname(root), encoding: 'utf8', shell: false, windowsHide: true, timeout: 15000,
  });
  assert.ifError(r.error);
  return { status: r.status, out: r.stdout, error: r.stderr };
}

test('EPCIS & CBV has one public ID, three discoverable skills and a usable CLI binary', () => {
  assert.equal(pkg.name, 'epcis');
  assert.equal(run(cli, ['--version']).out.trim(), 'EPCIS & CBV v' + pkg.version);
  assert.match(run(cli, ['--help']).out, /epcis demo/);
  for (const id of ['epcis', 'cbv', 'traceability']) {
    const skill = readFileSync(path.join(root, 'skills', id, 'SKILL.md'), 'utf8');
    assert.ok(skill.startsWith('---\nname: ' + id + '\n'));
  }
  assert.equal(require(legacy), require(cli));
});

test('old event and manufacturing invocations preserve JSON, errors and exit status', () => {
  for (const [args, prefix, status] of [
    [['cbv', 'lookup', 'shipping'], ['epcis'], 0],
    [['demo'], ['epcis'], 0],
    [['validate', '--file', path.join(root, 'kits/full/examples/epcis/r7.json')], ['epcis'], 0],
    [['validate', '--file', path.join(root, 'kits/full/examples/epcis/links.json'), '--target', '1.2'], ['epcis'], 2],
    [['check', '--project', path.join(root, 'kits/lite'), '--profile', 'lite', '--json'], [], 0],
    [['capacity', '--lines', '4', '--json'], [], 0],
    [['check'], [], 1],
  ]) {
    const current = run(cli, args);
    assert.equal(current.status, status, current.error);
    assert.deepEqual(run(legacy, prefix.concat(args)), current);
    if (status !== 1) assert.ok(JSON.parse(current.out));
  }
});

test('the legacy installer skill routes to the EPCIS manufacturing review in every host', async () => {
  const launch = async (host, skill) => {
    let result;
    await launchReview(host, { project: root, skill, run: (_, args) => { result = args.at(-1); } });
    return result;
  };
  for (const host of ['agy', 'codex', 'claude']) {
    const cbv = await launch(host, 'cbv');
    assert.match(cbv, host === 'agy' ? /cbv skill.*EPCIS & CBV/ : /epcis:cbv/);
    assert.match(cbv, /offline CBV demo/);
    const current = await launch(host, 'traceability');
    assert.equal(await launch(host, 'pg-traceability'), current);
    assert.match(current, /24 PostgreSQL/);
    assert.doesNotMatch(current, /pg-traceability/);
    assert.match(current, host === 'agy' ? /traceability skill/ : /epcis:traceability/);
  }
});
