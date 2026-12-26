#!/usr/bin/env node
'use strict';

// Plant one error at a time in a scratch copy of the rules and see whether
// the checks notice. A check that passes on broken rules proves nothing
// about working ones. The checkout itself is never modified.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ENGINE = 'kits/full/epcis/';
const FILES = ['cbv/review.cjs', 'cbv/fields.cjs', 'cbv/units.cjs', 'cbv/catalog.cjs',
  'validate.cjs', 'profile.cjs', 'history.cjs'];
// Fast and closest to the rules first. An error is caught by the first failure.
const TESTS = ['rule-boundaries', 'cbv', 'epcis', 'v060', 'v090', 'v100', 'v080-hydra-via-align'];
const TIMEOUT = 60000; // more when the slowest clean check needs a quarter of it
let timeouts = 0;

// Each kind lists [pattern, replacement]. Patterns match the code style of
// this repository and skip comment lines; they are not a JavaScript parser.
const KINDS = {
  rename: [[/(?<=\b(?:issue|report)\('|\berror: '|\bid = error \|\| '|\? '|: ')[A-Z][A-Za-z]+(?=')/g, 'Mutated']],
  silence: [[/(?<!function )\b(?:issue|report)\(/g, '(() => {})('],
    [/(?<!function )\bcheck\((?!,)/g, 'check(true || ']],
  severity: [[/, !strict\)/g, ', strict)'], [/, !conflict\)/g, ', conflict)'], [/(?<=\b(?:issue|report)\('.*), true\)/g, ', false)']],
  compare: [[/ === /g, ' !== '], [/ !== /g, ' === ']],
  logic: [[/ && /g, ' || '], [/ \|\| /g, ' && ']],
  bound: [[/ < /g, ' <= '], [/ > /g, ' >= '], [/ <= /g, ' < '], [/ >= /g, ' > ']],
  negate: [[/\bif \(!/g, 'if (']],
};
// Vocabulary group names look like rule codes but are not reported as such.
const NOT_CODES = new Set(['BizStep', 'Disp', 'BTT', 'SDT', 'ER', 'MeasurementType', 'SensorAlertType', 'Comp',
  'ObjectEvent', 'AggregationEvent', 'AssociationEvent', 'TransactionEvent', 'TransformationEvent']);

function plant(source, file, kinds = Object.keys(KINDS)) {
  const errors = [];
  let offset = 0;
  source.split('\n').forEach((text, index) => {
    if (!/^\s*(?:\/\/|const \{.*require\()/.test(text)) {
      for (const kind of kinds) {
        for (const [pattern, to] of KINDS[kind]) {
          for (const m of text.matchAll(pattern)) {
            if (kind === 'rename' && NOT_CODES.has(m[0])) continue;
            const at = offset + m.index;
            errors.push({ file, line: index + 1, column: m.index + 1, kind, from: m[0].trim(), to: to.trim(),
              text: text.trim(), source: source.slice(0, at) + to + source.slice(at + m[0].length) });
          }
        }
      }
    }
    offset += text.length + 1;
  });
  return errors;
}

function allErrors(kinds, files = FILES) {
  return files.flatMap(file => plant(fs.readFileSync(path.join(ROOT, ENGINE, file), 'utf8'), file, kinds));
}

// Resolves to 'passed', 'failed' or 'timeout'.
function run(cwd, args, limit = TIMEOUT) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: 'ignore' });
    // A planted error may loop forever. Not finishing counts as noticed, and
    // is counted apart because a very slow machine looks the same.
    let expired = false;
    const timer = setTimeout(() => { expired = true; timeouts++; child.kill('SIGKILL'); }, limit);
    child.on('error', reject);
    child.on('exit', status => { clearTimeout(timer); resolve(expired ? 'timeout' : status === 0 ? 'passed' : 'failed'); });
  });
}

const SUITE = "const r = require('./" + ENGINE + "assurance.cjs').runConformance();" +
  'process.exit(r.baseValid && r.passed === r.cases ? 0 : 1);';

async function verify({ kinds, files, workers = Math.max(1, Math.min(8, os.availableParallelism())), progress, start = run } = {}) {
  const errors = allErrors(kinds, files);
  timeouts = 0;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-planted-'));
  try {
    let next = 0, done = 0, slowest = 0, limit = 10 * TIMEOUT, clean;
    await Promise.all(Array.from({ length: Math.min(workers, errors.length) }, async (_, w) => {
      const dir = path.join(scratch, String(w));
      for (const part of ['kits', 'lib', 'scripts', 'test', 'package.json']) {
        fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
      }
      const passes = async (name, args) => {
        const begin = Date.now();
        const result = await start(dir, args, limit);
        slowest = Math.max(slowest, Date.now() - begin);
        // Before anything is planted, not finishing says nothing about the checks.
        if (result === 'timeout' && !next) throw new Error(`Time limit: ${name} did not finish within ${limit / 1000} s, before any error ` +
          'was planted. No check failed. The computer is too slow or too busy at the moment, or this file never ends: run it alone.');
        return result === 'passed';
      };
      const suite = () => passes('the conformance suite', ['-e', SUITE]);
      const tests = async () => {
        for (const name of TESTS) if (!await passes('test/' + name + '.test.cjs', ['test/' + name + '.test.cjs'])) return name;
        return null;
      };
      // Without a clean start every error would look caught. The other workers wait for it, because its time is
      // the measure for an error that never ends.
      if (w === 0) {
        clean = (async () => {
          const failed = await suite() ? await tests() : 'conformance suite';
          if (failed) throw new Error('The checks fail before any error is planted: ' + failed);
          limit = Math.max(TIMEOUT, 4 * slowest);
        })();
      }
      await clean;
      while (next < errors.length) {
        const error = errors[next++];
        const target = path.join(dir, ENGINE, error.file);
        const original = fs.readFileSync(target);
        fs.writeFileSync(target, error.source);
        error.suite = !await suite();
        error.caughtBy = error.suite ? 'conformance' : await tests();
        fs.writeFileSync(target, original);
        progress?.(++done, errors.length);
      }
    }));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const byKind = {};
  for (const e of errors) {
    const row = byKind[e.kind] ||= { planted: 0, conformance: 0, tests: 0, missed: 0 };
    row.planted++;
    row[e.suite ? 'conformance' : e.caughtBy ? 'tests' : 'missed']++;
  }
  const missed = errors.filter(e => !e.caughtBy).map(({ source, suite, caughtBy, ...e }) => e);
  return {
    schema: 'epcis/planted-errors/1.0',
    planted: errors.length,
    caught: errors.length - missed.length,
    byKind,
    timeouts,
    missed,
    limits: ['One change per run, from the listed kinds and files only. A clean result does not show that a rule is right, only that these changes would be noticed.'],
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = { '--kind': 'kinds', '--file': 'files', '--workers': 'workers' }[args[i]];
    const value = args[i + 1];
    const valid = key === 'kinds' ? Object.hasOwn(KINDS, value) : key === 'files' ? FILES.includes(value) : /^[1-9]\d?$/.test(value);
    if (!key || !valid) {
      console.error('Usage: node scripts/verify-planted.cjs [--kind ' + Object.keys(KINDS).join('|') + '] [--file ' +
        FILES.join('|') + '] [--workers N]');
      process.exit(1);
    }
    if (key === 'workers') opts.workers = Number(value);
    else if (!(opts[key] ||= []).includes(value)) opts[key].push(value);
  }
  if (process.stderr.isTTY) opts.progress = (n, total) => process.stderr.write('\r' + n + '/' + total);
  verify(opts).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.missed.length) process.exitCode = 2;
  }).catch(e => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { KINDS, FILES, ENGINE, plant, allErrors, run, verify };
