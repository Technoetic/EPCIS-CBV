'use strict';

// Withdrawal records. When a rule turns out to be wrong, the record names it
// and says why, and every receipt that relied on it is found again. Records
// are only ever added: the old verdicts stay as they were issued.
//
// Dependents run from data or code to rules, and from rules to receipts. A
// verdict is never corrected here, because a receipt does not hold the
// documents needed to repeat the review.

const { check, object, list, distinct } = require('./profile.cjs');
const { openReceipt, digestOf, RULE_FILES } = require('./assurance.cjs');
const { assessTrust } = require('./signing.cjs');
const shipped = require('./cbv/withdrawals.json');

const SCHEMA = 'epcis/withdrawals/1.0';

// Every code the review can report. Keep a code here after its rule is gone:
// receipts issued with it can still need a withdrawal.
const RULES = ('AbsentOriginal AggregationStateTarget AlertValue CompletenessUse ComponentFields Conflict ' +
  'CurieRequiresWeb DeprecatedTerm DidNotOccurWithCorrection EPCISProfile EventIDShape ExclusiveSensorSubjects ' +
  'IdentifierRole IdentifierSyntax InferByObservation InvalidTerm LegacyPartySGLN LegacyUrn LegacyVocNamespace ' +
  'MeanRequired MeasurementURI MissingBizStep PercentilePair PrivateTerm ReceivingInTransit RemovedTerm ' +
  'ReservedNamespace SubstanceIdentifier TaxonomyIdentifier UnboundPrefix UnitMismatch UnitNotChecked ' +
  'UnitWithoutQuantity UnknownTerm UnresolvedCorrection VerifyByInspection WrongVocabulary').split(' ');

// What falls with a table or a source file. Only these three reach a known
// few rules. A fault in any other source can change every finding.
const UNIT_RULES = ['UnitMismatch', 'UnitNotChecked'];
const DEPENDENTS = {
  ...Object.fromEntries(['data:terms', ...RULE_FILES.map(rel => 'code:' + rel)].map(k => [k, RULES])),
  'data:unitTable': UNIT_RULES,
  'code:cbv/units.cjs': UNIT_RULES,
  'code:history.cjs': ['AbsentOriginal', 'Conflict', 'UnresolvedCorrection'],
  ...Object.fromEntries(RULES.map(code => ['rule:' + code, [code]])),
};

const EFFECTS = ['over-reported', 'under-reported', 'both'];
const FIELDS = ['id', 'date', 'subject', 'effect', 'reason', 'rulesets', 'correctedRulesets', 'replacement'];

function text(value, path) {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= 2000, path, 'expected a non-empty text');
  return value;
}

function digests(value, path) {
  return distinct(list(value, path, 1).map((x, i) => {
    check(typeof x === 'string' && /^sha256:[0-9a-f]{64}$/.test(x), path + '[' + i + ']', 'expected a ruleset digest from a receipt');
    return x;
  }), path);
}

function readLedger(ledger, path) {
  object(ledger, path);
  check(ledger.schema === SCHEMA, path + '.schema', 'expected ' + SCHEMA);
  check(Object.keys(ledger).every(k => ['schema', 'withdrawals'].includes(k)), path, 'unsupported field');
  return list(ledger.withdrawals, path + '.withdrawals').map((w, i) => {
    const at = path + '.withdrawals[' + i + ']';
    object(w, at);
    // A misspelled field would silently change which receipts are found.
    for (const k of Object.keys(w)) check(FIELDS.includes(k), at, 'unsupported field ' + JSON.stringify(k));
    check(typeof w.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(w.id), at + '.id', 'supply a stable withdrawal ID');
    check(typeof w.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(w.date) &&
      Number.isFinite(Date.parse(w.date)) && new Date(w.date).toISOString().slice(0, 10) === w.date, at + '.date', 'expected a real date');
    check(typeof w.subject === 'string' && Object.hasOwn(DEPENDENTS, w.subject), at + '.subject',
      'expected rule:<code>, data:terms, data:unitTable or code:<rule file>');
    check(EFFECTS.includes(w.effect), at + '.effect', 'expected ' + EFFECTS.join(', '));
    text(w.reason, at + '.reason');
    if ('replacement' in w) text(w.replacement, at + '.replacement');
    const wrong = 'rulesets' in w ? digests(w.rulesets, at + '.rulesets') : null;
    const corrected = 'correctedRulesets' in w ? digests(w.correctedRulesets, at + '.correctedRulesets') : [];
    check(!wrong || !corrected.some(x => wrong.includes(x)), at + '.correctedRulesets', 'a ruleset cannot be both withdrawn and corrected');
    return { ...w, rules: DEPENDENTS[w.subject], wrong, corrected };
  });
}

function readLedgers(ledgers) {
  const all = ledgers.flatMap((ledger, i) => readLedger(ledger, 'withdrawals[' + i + ']'));
  distinct(all.map(w => w.id), 'withdrawals.id');
  return all.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1);
}

// A receipt that contradicts itself cannot clear a withdrawal: a verdict that
// its counts do not support, findings that no known code accounts for, a
// ruleset hash that is not the hash of its parts, or a printed report other
// than the one it describes.
function contradicts({ receipt, legacy, seal, report }) {
  if (seal === 'mismatch' || report === 'mismatch') return true;
  if (digestOf(receipt.ruleset.components ?? null) !== receipt.ruleset.digest) return true;
  const { valid, codes, errors, warnings, omittedFindings } = receipt.verdict || {};
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!count(errors) || !count(warnings) || valid !== (errors === 0)) return true;
  if (legacy) return false;
  if (!codes || typeof codes !== 'object' || Array.isArray(codes) || !count(omittedFindings)) return true;
  if (!Object.keys(codes).every(code => RULES.includes(code))) return true;
  const named = Object.values(codes);
  return !named.every(count) || named.reduce((a, b) => a + b, omittedFindings) !== errors + warnings;
}

// exact: the receipt shows that the withdrawn rule reported something under a
// ruleset the record names. estimated: the receipt cannot rule it out.
// null: the receipt shows that it did not rely on the withdrawn rule.
function reliance(withdrawal, { receipt, legacy, doubtful }) {
  const { effect, rules, wrong, corrected } = withdrawal;
  if (doubtful) return { tier: 'estimated', because: doubtful, codes: [] };
  const { verdict } = receipt;
  if (corrected.includes(receipt.ruleset.digest)) return null;
  const known = !wrong || wrong.includes(receipt.ruleset.digest);
  const reported = verdict.codes || {};
  const codes = rules.filter(code => Object.hasOwn(reported, code));
  if (effect !== 'under-reported') {
    if (codes.length) return { tier: known ? 'exact' : 'estimated', because: known ? 'rule-reported' : 'ruleset-not-listed', codes };
    // v0.10.0 receipts count findings without naming the rules.
    const silent = verdict.errors === 0 && verdict.warnings === 0;
    if (!silent && (legacy || verdict.omittedFindings !== 0)) return { tier: 'estimated', because: 'findings-not-named', codes };
  }
  if (effect === 'over-reported') return null;
  // A rule that stayed silent leaves no trace, so no receipt can be cleared.
  return { tier: 'estimated', because: known ? 'rule-may-have-missed' : 'ruleset-not-listed', codes };
}

// options: withdrawals (more ledgers), and verifyKey, keyOwner and at as in
// verifyReceipt. With a key, a receipt whose signature does not hold cannot
// clear a withdrawal either.
function withdrawalImpact(receipts, options = {}) {
  list(receipts, 'receipts', 1);
  const ledgers = options?.withdrawals === undefined ? [] : list(options.withdrawals, 'withdrawals');
  const withdrawals = readLedgers([shipped, ...ledgers]);
  const alerts = new Map();
  const alert = ({ reason, detail }, index) => {
    const hit = alerts.get(reason) || { reason, detail, count: 0, examples: [] };
    alerts.set(reason, { ...hit, count: hit.count + 1, examples: [...hit.examples, index].slice(0, 3) });
  };
  let doubtful = 0;
  const results = receipts.map((input, index) => {
    const opened = openReceipt(input);
    const trust = assessTrust(opened.receipt, options || {});
    const consistent = !contradicts(opened);
    if (!consistent) alert({ reason: 'RECEIPT_INCONSISTENT', detail: 'the receipt contradicts itself and clears nothing' }, index);
    if (trust.errors.length) alert({ reason: 'SIGNATURE_NOT_VALID', detail: 'the signature, its period or its signer does not hold; see verifyReceipt' }, index);
    for (const a of trust.alerts) alert(a, index);
    opened.doubtful = !consistent ? 'receipt-inconsistent' : trust.errors.length ? 'signature-not-valid' : null;
    if (opened.doubtful) doubtful++;
    const matches = withdrawals.flatMap(w => {
      const hit = reliance(w, opened);
      return hit ? [{ withdrawal: w.id, subject: w.subject, ...hit }] : [];
    });
    return { index, receipt: opened.receipt.digest ?? null, ruleset: opened.receipt.ruleset.digest ?? null, consistent,
      signature: trust.signature, signer: trust.signer,
      tier: matches.some(m => m.tier === 'exact') ? 'exact' : matches.length ? 'estimated' : null, matches };
  });
  return {
    schema: 'epcis/withdrawal-impact/1.1',
    reviewRequired: alerts.size > 0,
    alerts: [...alerts.values()],
    doubtful,
    withdrawals: withdrawals.map(({ rules, wrong, corrected, ...w }) => ({ ...w, dependentRules: rules.length === RULES.length ? 'all' : rules })),
    counts: { receipts: results.length, exact: results.filter(r => r.tier === 'exact').length,
      estimated: results.filter(r => r.tier === 'estimated').length, clear: results.filter(r => !r.tier).length },
    results,
    limits: [
      'Exact means the withdrawn rule reported a finding in that receipt; estimated receipts are candidates that the receipt alone cannot clear.',
      'A clear receipt relied on no recorded withdrawal. It does not mean that its rules are right.',
      'A signature is checked only with --verify-key. An unsigned receipt that was edited and hashed again consistently looks genuine here; verifyReceipt with the original documents tells them apart.',
      'Only the supplied receipts are searched. Captures and exports made with --cbv keep no receipt and are not found.',
      'Repeat the review on the original documents to replace a verdict.',
    ],
  };
}

module.exports = { withdrawalImpact, readLedgers, RULES, DEPENDENTS, EFFECTS };
