'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { envelope, validateEvent } = require('./validate.cjs');

const { modeName, enforce } = require('./cbv/review.cjs');

const MAX_BYTES = 4 * 1024 * 1024;

// Native JSON.parse and PostgreSQL jsonb both keep the last duplicate key.
// Reject ambiguity before parsing, including escaped spellings of a key.
function parseJSON(bytes, limit = MAX_BYTES) {
  check(bytes.length <= limit, 'JSON', bytes.length + ' bytes, this tool reads up to ' + limit + ' at once', 'TooLarge');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ProfileError('JSON', 'invalid UTF-8'); }
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' || ch === '{') {
      check(stack.length < 48, 'JSON', 'too deeply nested');
      stack.push(new Set());
    } else if (ch === ']' || ch === '}') {
      stack.pop();
    } else if (ch === '"') {
      const begin = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === ':' && stack.length) {
        let k;
        try { k = JSON.parse(text.slice(begin, i + 1)); }
        catch { throw new ProfileError('JSON', 'invalid key'); }
        check(!stack.at(-1).has(k), 'JSON', 'duplicate key');
        stack.at(-1).add(k);
      }
    }
  }
  try {
    return JSON.parse(text, (key, value, ctx) => {
      if (typeof value === 'number') {
        check(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER, 'JSON', 'unsafe number');
        // Reject decimal rounding before parsing can change an assertion.
        if (ctx?.source) check(decimalKey(ctx.source) === decimalKey(String(value)), 'JSON', 'numeric precision loss');
      }
      for (const s of typeof value === 'string' ? [key, value] : [key]) {
        check(!s.includes('\0') && s.isWellFormed(), 'JSON', 'invalid Unicode or NUL');
      }
      return value;
    });
  } catch (e) {
    if (e instanceof ProfileError) throw e;
    throw new ProfileError('JSON', 'malformed input');
  }
}

function decimalKey(value) {
  const [base, power = 0] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = base.split('.');
  const digits = (whole.replace('-', '') + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return (base.startsWith('-') ? '-' : '') + digits.slice(0, end) + 'e' + (Number(power) - fraction.length + digits.length - end);
}

function readLimited(file, limit, advice) {
  check(typeof file === 'string' && ['.json', '.jsonld'].includes(path.extname(file).toLowerCase()), 'file', 'supply a local .json or .jsonld file');
  const stat = fs.lstatSync(file);
  check(stat.isFile(), 'file', 'expected a regular JSON file');
  check(stat.size <= limit, 'file', path.basename(file) + ' has ' + (stat.size / 1024 / 1024).toFixed(1) + ' MiB, this tool reads a file of at most ' +
    limit / 1024 / 1024 + ' MiB. ' + advice, 'TooLarge');
  return parseJSON(fs.readFileSync(file), limit);
}

const SPLIT = 'Split the eventList by time or by lot into several documents and give each with its own --file';

// Callers pass readJSON to map(), so it takes no second argument.
function readJSON(file) {
  return readLimited(file, MAX_BYTES, SPLIT);
}

// A masked receipt repeats every event with longer identifiers, so it can be
// larger than the documents it was issued for.
const MAX_RECEIPT_BYTES = 16 * MAX_BYTES;
function readReceipt(file) {
  return readLimited(file, MAX_RECEIPT_BYTES, 'Issue it for fewer documents at a time');
}

// Refuse to issue what readReceipt could not read back.
function receiptText(value, what = 'receipt', advice = 'issue receipts for fewer documents at a time or without the masked events') {
  const fits = ok => check(ok, what, 'larger than ' + MAX_RECEIPT_BYTES / 1024 / 1024 + ' MiB, ' + advice, 'TooLarge');
  let text;
  // Node holds no string of more than about 512 MB.
  try { text = JSON.stringify(value, null, 2); }
  catch (e) { fits(!(e instanceof RangeError)); throw e; }
  // Windows PowerShell saves it with a mark of three bytes and longer line ends.
  let bytes = Buffer.byteLength(text) + 5;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) bytes++;
  fits(bytes <= MAX_RECEIPT_BYTES);
  return text;
}

// One line on stderr, so that a report on stdout is not read past its alerts.
function reviewLine(report) {
  const reasons = [...new Set((report.alerts || []).map(a => a.reason))];
  if (report.reviewRequired) console.error('epcis: review required — ' + reasons.length + ' reason(s): ' + reasons.join(', '));
}

// The database keeps one row for each class in a list.
function oneLinePerClass(event, path) {
  for (const k of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
    const all = (event[k] || []).map(q => q.epcClass);
    check(new Set(all).size === all.length, path + '.' + k, 'the same lot or class is on two lines. EPCIS allows it and the file commands ' +
      'add the lines up, but the database keeps one line. Add the amounts up into one line', 'Unsupported');
  }
}

async function capture(store, doc, policy = 'rollback', cbv) {
  if (cbv !== undefined) modeName(cbv);
  const { events, ext } = envelope(doc);
  check(['rollback', 'proceed'].includes(policy), 'policy', 'expected rollback or proceed');
  check(policy !== 'proceed' || !events.some(e => e && Object.hasOwn(e, 'errorDeclaration')),
    'policy', 'correction sets require rollback');
  const accepted = [], indices = [], errors = [];
  events.forEach((event, index) => {
    try {
      const path = 'eventList[' + index + ']';
      if (cbv) enforce(event, ext, path, cbv);
      else validateEvent(event, ext, path);
      oneLinePerClass(event, path);
      indices.push(index);
      accepted.push(event);
    } catch (e) {
      if (policy === 'rollback' || !(e instanceof ProfileError)) throw e;
      errors.push({ index, path: e.path, code: e.code });
    }
  });
  if (accepted.length === 0) return { inserted: 0, replayed: 0, declared: 0, rejected: errors.length, errors };
  const stats = await store.capture({ ...doc, epcisBody: { eventList: accepted } }, policy);
  for (const error of stats.errors) errors.push({ ...error, index: indices[error.index] });
  return { ...stats, rejected: errors.length, errors: errors.sort((a, b) => a.index - b.index) };
}

module.exports = { MAX_BYTES, parseJSON, readJSON, readReceipt, receiptText, reviewLine, MAX_RECEIPT_BYTES, capture };
