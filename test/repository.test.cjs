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

// The job all-passed is compared as a whole, because one more word can make it always green.
function requiredCheck(written) {
  const text = written.replace(/\r\n/g, '\n');
  // defaults or env of the workflow would reach into every job.
  const top = [...text.matchAll(/^([^\s#][^:\r\n]*)/gm)].map(m => m[1]);
  assert.deepEqual(top.filter(key => !['name', 'run-name', 'on', 'permissions', 'concurrency', 'jobs'].includes(key)), [], 'keys of the workflow');
  // jobsOf passes over a job whose key is written in another way.
  for (const line of text.split('\njobs:\n')[1].split('\n')) assert.ok(!/^ {0,2}[^ #]/.test(line) || /^ {2}[\w-]+:$/.test(line), line);
  const { 'all-passed': last, ...others } = jobsOf(text);
  assert.ok(last && Object.keys(others).length >= 3);
  // The values without the comments behind them.
  const plain = keys => Object.fromEntries(Object.entries(keys).map(([key, value]) => [key, value.replace(/(?:^|[ \t]+)#.*$/gm, '')]));
  const { steps, ...keys } = readJob(text, 'all-passed');
  const { needs, 'timeout-minutes': minutes, 'runs-on': system, ...rest } = plain(keys);
  assert.deepEqual(rest, { name: 'all-passed', if: 'always()' });
  assert.deepEqual(/^\[(.+)\]$/.exec(needs)[1].split(', ').sort(), Object.keys(others).sort());
  assert.match(minutes, /^\d+$/);
  assert.match(system, /^ubuntu-[\w.-]+$/);
  assert.equal(steps.length, 1);
  const { name, ...step } = plain(steps[0]);
  assert.ok(name);
  assert.deepEqual(step, { env: "\nRESULTS: ${{ join(needs.*.result, ' ') }}",
    run: '|\necho "Results: $RESULTS"\ntest -n "$RESULTS"\nfor result in $RESULTS; do test "$result" = success; done' });
  for (const [key, job] of Object.entries(others)) assert.doesNotMatch(job, /continue-on-error/, key);
}

test('the one required check waits for every other job and accepts only success', () => {
  requiredCheck(read('.github/workflows/verify.yml'));
  // GitHub knows the check by its name only, so no other job may have it.
  const dir = path.join(ROOT, '.github/workflows');
  const named = fs.readdirSync(dir).flatMap(file => fs.readFileSync(path.join(dir, file), 'utf8').match(/^(?: {2}| {4}name: *["']?)all-passed\b/gm) || []);
  assert.deepEqual(named, ['  all-passed', '    name: all-passed']);
  // The commands behind npm test and npm run parity.
  const { scripts } = require('../package.json');
  assert.deepEqual([scripts.test, scripts.parity], ['node --test', 'node scripts/check-doc-parity.cjs']);
});

test('a required check that is always green is noticed, and a comment or a newer runner is not', () => {
  const written = read('.github/workflows/verify.yml'), at = written.indexOf('\n  all-passed:\n');
  // Without the comments of the last job, so that one more comment there does not hide the places below.
  const text = written.slice(0, at) + written.slice(at).replace(/[ \t]+#.*$/gm, '');
  // In the last job only. A value that may change (runner, timeout, names) is not named here.
  const change = (from, to) => {
    assert.equal(text.slice(at).split(from).length, 2, from);
    return text.slice(0, at) + text.slice(at).replace(from, () => to);
  };
  const loop = 'for result in $RESULTS; do test "$result" = success; done\n', name = '    name: all-passed\n';
  const step = /^ {6}- name: .*\n/m.exec(text.slice(at))[0], env = "          RESULTS: ${{ join(needs.*.result, ' ') }}\n";
  const broken = {
    '|| true': change(loop, loop.trimEnd() + ' || true\n'),
    '|| true on the next line': change(loop, loop.trimEnd() + ' \\\n            || true\n'),
    'exit 0 after the loop': change(loop, loop + '          exit 0\n'),
    'exit 0 before the loop': change(loop, 'exit 0\n          ' + loop),
    'the lines folded into one echo': change('        run: |\n', '        run: >\n'),
    'the job may fail': change(name, name + '    continue-on-error: true\n'),
    'the step may fail': change(step, step + '        continue-on-error: true\n'),
    'the step is skipped': change(step, step + '        if: false\n'),
    'another shell': change(step, step + '        shell: "true {0}"\n'),
    'another shell for the job': change(name, name + '    defaults:\n      run:\n        shell: "true {0}"\n'),
    'another shell for the workflow': text.replace('\njobs:\n', '\n"defaults":\n  run:\n    shell: "true {0}"\n\njobs:\n'),
    'other results': change(env, '          RESULTS: success\n'),
    'one more variable': change(env, env + '          BASH_ENV: other.sh\n'),
    'a step before it': change(step, '      - run: echo "RESULTS=success" >> "$GITHUB_ENV"\n' + step),
    'skipped when a job fails': change('    if: always()\n', ''),
    'another name': change(name, '    name: passed\n'),
    'a job that is not waited for': text.slice(0, at) + text.slice(at).replace(/needs: \[[\w-]+, /, 'needs: ['),
    'a new job that is not waited for': text.slice(0, at) + '\n  lint: # new\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' + text.slice(at),
    'another job may fail': text.replace('\n  platforms:\n', '\n  platforms:\n    continue-on-error: true\n'),
  };
  for (const [why, changed] of Object.entries(broken)) {
    assert.notEqual(changed, text, why);
    assert.throws(() => requiredCheck(changed), { code: 'ERR_ASSERTION' }, why);
  }
  // A line break that only YAML knows ends the comment before it.
  for (const end of ['\r', '\x85', '\u2028', '\u2029']) {
    assert.throws(() => requiredCheck(change(name, `${name}    # why${end}    continue-on-error: true\n`)), /a line ends with/);
  }
  const behind = part => change(part, part.trimEnd() + ' # why\n');
  for (const part of [name, env, loop, '    if: always()\n', '        env:\n', '        run: |\n', step]) requiredCheck(behind(part));
  for (const fine of [text.replace(/\n/g, '\r\n'), change(env, '          # why\n\n' + env), change(loop, '# why\n          ' + loop),
    text.slice(0, at) + text.slice(at).replace(/runs-on: .*/, 'runs-on: ubuntu-28.04 # newer'), text.slice(0, at) + text.slice(at).replace(/timeout-minutes: .*/, 'timeout-minutes: 11 # slow'),
    change(step, '      - name: Look at every job\n')]) requiredCheck(fine);
});

test('CI runs the checks exactly as written, and no step can be skipped or ignored', () => {
  const text = read('.github/workflows/verify.yml');
  assert.doesNotMatch(text, /^(?:env|defaults):/m);
  // Either of these would check the code of main in place of the change.
  for (const other of [/^[^#\n]*pull_request_target/m, /^(?:[^#\n]*[\s{,])?["']?(?:ref|repository)["']? *:/m]) assert.doesNotMatch(text, other);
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
  for (const system of ['ubuntu-latest', 'windows-latest', 'macos-15-intel']) assert.ok(platforms.includes(system), system);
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
