'use strict';

const path = require('node:path');
const { check } = require('../profile.cjs');
const { readJSON, receiptText, reviewLine } = require('../input.cjs');
const { entries, groups, summary, lookup } = require('./catalog.cjs');
const { normalize } = require('./fields.cjs');
const { review } = require('./review.cjs');
const { validationReceipt } = require('../assurance.cjs');
const { readSecretFile } = require('../masking.cjs');
const { matchParty } = require('./party.cjs');

const HELP = [
  'EPCIS & CBV • GS1 CBV 2.0 • local profile, JSON to stdout',
  '  epcis cbv list [--group BizStep] [--search 출하]',
  '  epcis cbv lookup <compact|web-URI|typed-URN> [--group BizStep]',
  '  epcis cbv validate --file doc.json [--file ...] [--profile compliant|compatible]',
  '                     [--receipt [--mask (--secret-file secret.txt | --allow-guessable)]]',
  '  epcis cbv normalize --file doc.json --to compact|web',
  '  epcis cbv party --file route.json --mapping mapping.json --entity entity.jsonld',
  '  epcis cbv demo [--out new.html]',
  'Groups • ' + groups.join(', '),
  'Validation defaults to compliant. Only a separate normalize command changes spellings.',
  'Exit 0 success, 2 validation errors, unknown lookup or party on hold, 1 usage or input error.',
].join('\n');

const flags = {
  list: ['group', 'search'], lookup: ['group'], validate: ['file', 'profile', 'receipt', 'mask', 'secret-file', 'allow-guessable'],
  normalize: ['file', 'to'], party: ['file', 'mapping', 'entity'], demo: ['out'],
};

function output(value, ok = true) {
  if (!ok) process.exitCode = 2;
  console.log(JSON.stringify(value, null, 2));
}

function validate(docs, mode, options = {}) {
  if (!options.receipt) {
    const result = review(docs, mode);
    return output(result, result.valid);
  }
  const result = validationReceipt(docs, mode, { ...(options.mask ? { mask: true, maskOptions: options.maskOptions } : {}) });
  const text = receiptText(result);
  if (!result.valid) process.exitCode = 2;
  console.log(text);
  if (result.receipt.masked) reviewLine(result.receipt.masked);
}

function run(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return console.log(HELP);
  const [command, ...args] = argv;
  check(Object.hasOwn(flags, command), 'cbv', 'unknown command, see cbv --help');
  const opts = Object.create(null), files = [];
  const key = command === 'lookup' && args.shift();
  if (command === 'lookup') check(key && !key.startsWith('--'), 'lookup', 'supply a term or URI');
  for (let i = 0; i < args.length; i++) {
    const name = args[i].slice(2);
    check(args[i].startsWith('--') && (name === 'json' || flags[command].includes(name)) &&
      !(name in opts), 'cbv', 'invalid or repeated option');
    if (['json', 'receipt', 'mask', 'allow-guessable'].includes(name)) opts[name] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), name, 'value required');
      if (name === 'file') files.push(value);
      else opts[name] = value;
    }
  }
  if (opts.group) check(groups.includes(opts.group), 'group', 'use an exact group name from cbv --help');
  if (command === 'list') {
    const query = (opts.search || '').trim().toLowerCase();
    const terms = entries.filter(entry => (!opts.group || opts.group === entry.group) &&
      [entry.term, entry.labelKo, entry.web, entry.urn, ...entry.fields].some(s => s?.toLowerCase().includes(query)));
    return output({ catalog: summary(), count: terms.length, terms });
  }
  if (command === 'lookup') {
    const hit = lookup(key);
    if (!hit || (opts.group && hit.entry.group !== opts.group)) {
      return output({ found: false, code: hit ? 'WrongVocabulary' : 'UnknownTerm' }, false);
    }
    return output({ found: true, form: hit.form, ...hit.entry });
  }
  if (command === 'demo') {
    const { demo, render } = require('./demo.cjs');
    if (!opts.out) return output(demo());
    check(path.extname(opts.out).toLowerCase() === '.html', 'out', 'use a new HTML file');
    require('node:fs').writeFileSync(opts.out, render(), { flag: 'wx', encoding: 'utf8' });
    return output({ fixture: 'CBV', path: path.resolve(opts.out) });
  }
  if (command === 'validate') {
    check(files.length && files.length <= 16, 'file', 'supply 1..16 documents');
    check(!opts.mask || opts.receipt, 'mask', '--mask requires --receipt');
    check(opts.mask || !(opts['secret-file'] || opts['allow-guessable']), 'mask', '--secret-file and --allow-guessable require --mask');
    return validate(files.map(readJSON), opts.profile, { receipt: opts.receipt, mask: opts.mask, maskOptions: {
      ...(opts['secret-file'] ? { secret: readSecretFile(opts['secret-file']) } : {}),
      ...(opts['allow-guessable'] ? { allowGuessable: true } : {}) } });
  }
  check(files.length === 1, 'file', 'supply exactly one document');
  if (command === 'normalize') return output(normalize(readJSON(files[0]), opts.to));
  check(opts.mapping && opts.entity, 'party', 'supply --mapping and --entity');
  const result = matchParty(readJSON(files[0]), readJSON(opts.mapping), readJSON(opts.entity));
  return output(result, result.matched);
}

module.exports = { run, validate };
