'use strict';

// The parser and the help read one table (kits/full/epcis/options.cjs). These tests hold that table to the code
// behind it: an option nobody reads, or one that is read but not listed, fails here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7 = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const R7_LOT = 'https://id.gs1.org/01/09520123456795/10/R7';
const { commands, help } = require('../kits/full/epcis/options.cjs');
const source = fs.readFileSync(path.join(ROOT, 'kits', 'full', 'epcis', 'extras.cjs'), 'utf8').replace(/\r\n/g, '\n');

const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
const all = Object.entries(commands).flatMap(([command, list]) => Object.keys(list).map(name => [command, name]));

// Text of one top-level function, up to its closing brace in the first column.
function bodyOf(name) {
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}\n', start));
}
const HELPERS = ['signingOptions', 'verifyKeyOptions', 'maskOptions', 'gcpOptions', 'outputReview'];

// Text of the code that answers one command.
function codeOf(command, name) {
  let text = bodyOf({ dl: 'runDl', fold: 'runFold', dte: 'runDte', contracts: 'runContracts' }[command]);
  if (command === 'dte' || command === 'contracts') {
    const start = text.search(new RegExp(`\\n  if \\((?:sub|name) === '${name}'`));
    assert.ok(start >= 0, command + ' ' + name);
    text = text.slice(start, text.indexOf('\n  }\n', start));
  }
  return text;
}
const withHelpers = text => text + HELPERS.filter(h => text.includes(h + '(')).map(bodyOf).join('\n');

const reads = (text, option) => new RegExp(`(?:opts|reps)(?:\\.${option}\\b|\\['${option}'\\])|'${option}'`).test(text);

test('every option in the table is read by the code of its command', () => {
  for (const [command, name] of all) {
    const text = withHelpers(codeOf(command, name));
    for (const [option] of commands[command][name].options) {
      if (command === 'dl' && name === 'validate' && option === 'to') assert.fail('validate has no direction');
      assert.ok(reads(text, option), `${command} ${name} --${option}`);
    }
  }
});

test('every option that the code reads is in the table', () => {
  for (const command of ['dte', 'contracts', 'fold']) {
    for (const name of Object.keys(commands[command])) {
      const listed = new Set(commands[command][name].options.map(o => o[0]));
      const read = [...codeOf(command, name).matchAll(/(?:opts|reps)(?:\.([a-z]+)\b|\['([a-z-]+)'\])/g)].map(m => m[1] || m[2]);
      for (const option of read) assert.ok(listed.has(option), `${command} ${name} reads --${option}`);
    }
  }
});

test('the help names every option, and its guide exists', () => {
  for (const [command, name] of all) {
    const text = help(command, [name, '--help'].filter(Boolean)), { options, guide } = commands[command][name];
    for (const [option] of options) assert.ok(text.includes('--' + option), `${command} ${name} --${option}`);
    const [file, anchor] = guide.split('#');
    const doc = fs.readFileSync(path.join(ROOT, file), 'utf8');
    if (anchor) assert.ok(doc.includes(`id="${anchor}"`), guide);
  }
});

test('--help answers for one command and changes nothing', () => {
  const one = run('contracts', 'blastRadius', '--help');
  assert.equal(one.status, 0);
  assert.match(one.stdout, /--root URI/);
  assert.match(one.stdout, /--fail-on-review/);
  const list = run('contracts', '--help');
  for (const name of Object.keys(commands.contracts)) assert.match(list.stdout, new RegExp(`^  ${name} `, 'm'));
  assert.match(run('dte', '-h').stdout, /^  secret /m);
  assert.match(run('fold', '--help').stdout, /--as-of-record-time/);
  assert.match(run('--help').stdout, /epcis contracts --help/);
});

test('an unknown option or name says where the list is', () => {
  const option = run('contracts', 'blastRadius', '--file', R7, '--root', R7_LOT, '--budgets', '5');
  assert.equal(option.status, 1);
  assert.match(option.stderr, /unknown option: --budgets \(--help lists them\)/);
  const name = run('contracts', 'blastradius', '--file', R7);
  assert.equal(name.status, 1);
  assert.match(name.stderr, /unknown contract: blastradius \(see: epcis contracts --help\)/);
  // Versions before 0.15 took --to here and ignored it.
  assert.equal(run('dl', 'validate', '--value', R7_LOT, '--to', 'urn').status, 1);
  assert.equal(run('dl', 'validate', R7_LOT).status, 0);
});

test('the old name of lineageLeadTime still works', () => {
  const now = run('contracts', 'lineageLeadTime', '--file', R7, '--root', R7_LOT);
  const old = run('contracts', 'criticalPathLeadTime', '--file', R7, '--root', R7_LOT);
  assert.equal(now.status, 0);
  assert.equal(old.status, 0);
  assert.equal(old.stdout, now.stdout);
});
