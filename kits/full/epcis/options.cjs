'use strict';

// Every option of dl, fold, dte and contracts, in one place. The parser and the help both read this table, so
// the help cannot leave an option out or name one that does not exist.
//
// An option is [name, value, text, marks]. A value of null means a switch. Marks: 'required', 'repeat'.

const DOCS = ['file', 'document.json', 'EPCIS document, up to 16', 'required repeat'];
const SOME_DOCS = ['file', 'document.json', 'EPCIS document, up to 16', 'repeat'];
const ROOT = ['root', 'URI', 'the lot, item or container to start from: a Digital Link or an EPC URN', 'required'];
const SCOPE = ['root', 'URI', 'only events connected with this lot, item or container'];
const AT = ['at', 'instant', 'as if it were this moment: later events are left out'];
const KNOWN_AT = ['as-of-record-time', 'instant', 'only what the repository had recorded by this moment'];
const REVIEW = ['fail-on-review', null, 'exit 2 when a person has to look at the answer'];
const SIGN = [
  ['sign-key', 'key.pem', 'sign the result with this Ed25519 private key (PEM or JWK)'],
  ['verification-method', 'URI', 'which key signs, for example did:web:example.org#key-1; needed with --sign-key'],
  ['created', 'instant', 'signing time to write down (default: now)'],
  ['proof-purpose', 'name', 'purpose to write down (default: assertionMethod)'],
];
const CHECK_SIGNATURE = [
  ['verify-key', 'key.pub.pem', 'check the signature with this Ed25519 public key (PEM or JWK)'],
  ['key-owner', 'URI', 'whose key that is; without it nobody is authenticated'],
  ['at', 'instant', 'check as of this moment (default: now)'],
  ['verification-method', 'URI', 'accept only a signature that names this key'],
  ['proof-purpose', 'name', 'accept only this purpose'],
  ['require-authenticated', null, 'exit 2 unless the signer is authenticated'],
];
const STATUS = ['status-checked', null, 'say that you looked up the credentialStatus of the file and it is not revoked'];
const SECRET = [
  ['secret-file', 'secret.txt', 'the masking secret, a file made with: epcis dte secret'],
  ['allow-guessable', null, 'mask without a secret, as versions before 0.15 did; short serial numbers can be guessed'],
];
const ENVELOPE = ['envelope', null, 'put the result into schema, source, advisory and summary'];
const MILESTONES = ['budget-milestones', null, 'say at which share of each limit the result stands'];
const CONTENT_ORDER = ['content-key-order', null, 'order events of the same time by content instead of eventID'];
const PREFIX = [
  ['gcp-length', 'N', 'length of the GS1 company prefix; no URN can be made without it'],
  ['gcp-prefix', 'P=N', 'companies whose numbers start with P have a prefix of length N', 'repeat'],
  ['gcp-table', 'table.json', 'the same as a file'],
];
const WINDOW = [
  ['ge-event-time', 'instant', 'only events at or after this time'],
  ['lt-event-time', 'instant', 'only events before this time'],
];

const commands = {
  contracts: {
    // recall
    blastRadius: { does: 'Everything that one lot, item or container may have affected.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['budget', 'N', 'stop after N results (default 1000); a cut result is marked'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      REVIEW,
    ] },
    weightedBlastRadius: { does: 'The same, with the share of the root in every product and a mass balance.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['budget', 'N', 'stop after N results (default 1000); a cut result is marked'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      ['convert-units', null, 'convert units of the same kind before adding up'],
      ['tolerance', 'fraction', 'accepted difference between input and output of a process'],
      ['max-depth', 'N', 'follow at most N processes back'],
      REVIEW,
    ] },
    statusBasis: { does: 'Whether each product was seen leaving or arriving, or only inferred from packing.', guide: 'docs/epcis.md#contracts', options: [
      ROOT, DOCS, AT, KNOWN_AT,
      ['no-retracted', null, 'leave out things whose only evidence was declared wrong'],
      REVIEW,
    ] },
    lineageLeadTime: { does: 'Time from the root to each product, along the recorded processes.', guide: 'docs/epcis.md#v080', options: [
      ROOT, DOCS, AT, KNOWN_AT, CONTENT_ORDER,
    ] },

    // keeping a verdict
    validationReceipt: { does: 'Write down which rules judged which documents, with hashes of both.', guide: 'docs/cbv.md#receipt', options: [
      DOCS,
      ['profile', 'compliant|compatible', 'which CBV check to run (default: compliant)'],
      ['mask', null, 'add the events with identifiers hidden; needs --secret-file'],
      ...SECRET, ...SIGN,
    ] },
    verifyReceipt: { does: 'Check a receipt against the documents and against the rules of today.', guide: 'docs/cbv.md#receipt', options: [
      ['receipt', 'receipt.json', 'the receipt to check', 'required'],
      SOME_DOCS,
      ['allow-legacy', null, 'accept a receipt of v0.10.0 without hashes, or masked events of v0.14.1 and earlier'],
      ...CHECK_SIGNATURE, SECRET[0],
    ] },
    withdrawalImpact: { does: 'Find receipts that rest on a rule found wrong since.', guide: 'docs/cbv.md#withdrawals', options: [
      ['receipt', 'receipt.json', 'receipt to look at, up to 1000', 'required repeat'],
      ['withdrawals', 'withdrawals.json', 'your own list of withdrawn rules, added to the built-in one', 'repeat'],
      ...CHECK_SIGNATURE.slice(0, -1),
    ] },
    judgmentProfile: { does: 'Judge the affected things by a stated profile and keep profile, input and result together.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['profile', 'baseline|strict|recall', 'built-in profile (default: baseline)'],
      ['profile-file', 'profile.json', 'your own profile instead'],
      ['budget', 'N', 'stop after N results'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      ...SECRET, ...SIGN, REVIEW,
    ] },
    judgmentStaleness: { does: 'Whether documents or calculation have changed since a judgment was made.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ['judgment', 'judgment.json', 'the judgment to check', 'required'],
      SOME_DOCS,
      ...CHECK_SIGNATURE, SECRET[0],
    ] },

    // signatures and logs
    signArtifact: { does: 'Put an Ed25519 signature on a JSON file.', guide: 'docs/signing.md#sign', options: [
      ['file', 'any.json', 'the file to sign', 'required'],
      ...SIGN,
    ] },
    verifyArtifact: { does: 'Check the signature of a JSON file.', guide: 'docs/signing.md#verify', options: [
      ['file', 'signed.json', 'the signed file', 'required'],
      ...CHECK_SIGNATURE, STATUS,
    ] },
    transparencyLog: { does: 'Start a log in which later changes show, or add to one.', guide: 'docs/signing.md#log', options: [
      ['file', 'any.json', 'file to add, up to 256', 'repeat'],
      ['existing-log', 'log.json', 'continue this log'],
      ['timestamp', 'instant', 'time to write down (default: now)'],
      ['verify-key', 'key.pub.pem', 'public key that signed --existing-log, when --sign-key is another key'],
      ...SIGN,
    ] },
    transparencyReceipt: { does: 'Prove that one entry is in a log.', guide: 'docs/signing.md#log', options: [
      ['log', 'log.json', 'the log', 'required'],
      ['index', 'N', 'number of the entry, from 0', 'required'],
    ] },
    transparencyConsistency: { does: 'Prove that an older log is the beginning of this one.', guide: 'docs/signing.md#log', options: [
      ['log', 'log.json', 'the log', 'required'],
      ['old-size', 'N', 'number of entries the older log had', 'required'],
    ] },
    verifyTransparency: { does: 'Check such a proof: --entry with --receipt, or --consistency with the two sizes and roots.', guide: 'docs/signing.md#log', options: [
      ['entry', 'any.json', 'the file that should be in the log'],
      ['receipt', 'inclusion.json', 'the proof made by transparencyReceipt'],
      ['root', 'hash', 'root hash of the log, received another way'],
      ['tree-size', 'N', 'number of entries that go with --root'],
      ...CHECK_SIGNATURE,
      ['consistency', 'consistency.json', 'the proof made by transparencyConsistency'],
      ['old-size', 'N', 'entries of the older log'],
      ['old-root', 'hash', 'root hash of the older log, noted at the time'],
      ['new-size', 'N', 'entries of the newer log'],
      ['new-root', 'hash', 'root hash of the newer log'],
    ] },

    // units
    convertUnit: { does: 'Convert a value between two unit codes of the same kind.', guide: 'docs/cbv.md#unit-table', options: [
      ['value', 'N', 'the number', 'required'],
      ['from', 'code', 'UN/CEFACT Rec 20 code, for example GRM', 'required'],
      ['to', 'code', 'UN/CEFACT Rec 20 code, for example KGM', 'required'],
      ['measurement', 'type', 'CBV measurement type both units have to fit, for example Temperature'],
      ['no-affine', null, 'refuse temperatures, whose zero points differ'],
    ] },
    auditUnit: { does: 'Find unit codes that were withdrawn or are about to be.', guide: 'docs/cbv.md#unit-table', options: [
      ['code', 'code', 'unit code to look up', 'repeat'],
      ['file', 'document.json', 'or a document to search, up to 16', 'repeat'],
    ] },

    // identifiers and queries
    identifierRetirementChain: { does: 'Suggest the present form of an old identifier, term or corrected event.', guide: 'docs/epcis.md#contracts', options: [
      ['identifier', 'URN', 'an old EPC URN'],
      ['term-group', 'group', 'with --term: BizStep, Disposition, BTT, SDT, ER or Comp'],
      ['term', 'name', 'an old CBV term'],
      ['event-id', 'URI', 'an event that was declared wrong; needs --file'],
      SOME_DOCS, ENVELOPE,
    ] },
    queryWindowDisclosure: { does: 'Run a query and say which limits and time windows it applied.', guide: 'docs/epcis.md#query', options: [
      DOCS,
      ['where', 'query.json', 'the query (default: everything)'],
      ['effective', null, 'leave out events that were declared wrong'],
      AT, KNOWN_AT, ENVELOPE, MILESTONES,
    ] },

    // analysis
    lotCooccurrence: { does: 'Materials, machines and suppliers that occur together. This is no evidence of a cause.', guide: 'docs/epcis.md#contracts', options: [
      DOCS, SCOPE, ...WINDOW,
      ['resources', 'material,equipment,supplier', 'which kinds to compare (default: all three)'],
      ['min-count', 'N', 'leave out pairs seen fewer times (default 1)'],
      ['rare-threshold', 'N', 'mark things seen at most this often as rare (default 1)'],
      ['adjust', null, 'correct for things that occur everywhere'],
      ['adjust-max-neighbors', 'N', 'with --adjust: neighbours to compare with'],
      ['adjust-max-ways', 'N', 'with --adjust: largest group to split up'],
      ['adjust-max-rank-drop', 'N', 'with --adjust: places a pair may fall'],
      ['adjust-score-drop-ratio', 'fraction', 'with --adjust: share of its score a pair may lose'],
      ['adjust-vote-weight', 'fraction', 'with --adjust: weight of the neighbours'],
      AT, KNOWN_AT, CONTENT_ORDER, ENVELOPE, MILESTONES,
    ] },
    sensorTraceAnomaly: { does: 'Stretches of a sensor series that do not look like the rest.', guide: 'docs/sensor-benchmark.md', options: [
      DOCS, SCOPE, ...WINDOW,
      ['method', 'knn|focus-online', 'compare with similar stretches, or watch for a lasting shift (default: knn)'],
      ['threshold', 'N', 'alarm above this score (default: 2.5, for focus-online 15)'],
      ['time-gap-factor', 'N', 'a pause this many times longer than usual cuts the series (default 3)'],
      ['window-size', 'N', 'knn: values in one stretch (default 4)'],
      ['step', 'N', 'knn: distance between stretches (default 1)'],
      ['k', 'N', 'knn: number of similar stretches (default 2)'],
      ['distance', 'euclidean|dtw', 'knn: how to compare (default: euclidean)'],
      ['normalize', 'zscore|none', 'knn: scale before comparing (default: zscore)'],
      ['min-points', 'N', 'knn: fewer values than this are not scored'],
      ['classify', null, 'knn: say whether a stretch is a jump, a drift or a gap'],
      ['score-axes', null, 'knn: add a length-corrected score'],
      ['score-band-high', 'N', 'with --score-axes: from here on high'],
      ['score-band-medium', 'N', 'with --score-axes: from here on medium'],
      ['calibration', 'samples.json', 'with --score-axes: earlier scores to compare with'],
      ['warmup', 'N', 'focus-online: values that set the normal level (default 6)'],
      ['min-shift', 'N', 'focus-online: smallest shift that counts, in standard deviations (default 1.5)'],
      ['scale-floor', 'N', 'focus-online: smallest standard deviation assumed (default 0.25)'],
      ['interval-weighted', null, 'add averages weighted by the time between values'],
      AT, KNOWN_AT, CONTENT_ORDER, ENVELOPE,
    ] },

    // the tool itself
    conformanceSuite: { does: 'Run the built-in cases that break one rule each.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
    evidenceCoverage: { does: 'What the tests of this tool were compared with.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
    tableReport: { does: 'Check that the vocabulary and unit tables agree with each other.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
  },

  dte: {
    wrap: { does: 'Put EPCIS events into the credential format of the UN Transparency Protocol.', guide: 'docs/signing.md#sign', options: [
      DOCS,
      ['id', 'URI', 'identifier of the new credential', 'required'],
      ['issuer', 'DID', 'who issues it, for example did:web:example.org', 'required'],
      ['issuer-name', 'text', 'name of the issuer', 'required'],
      ['name', 'text', 'name of the credential'],
      ['valid-from', 'instant', 'valid from this moment'],
      ['valid-until', 'instant', 'valid until this moment'],
      ['untp-context', 'URL', 'another version of the UNTP context'],
      ...SIGN, MILESTONES,
    ] },
    verify: { does: 'Check a credential: its form, period and signature, and whether it holds your events.', guide: 'docs/signing.md#verify', options: [
      ['file', 'credential.json', 'the credential', 'required'],
      ['source', 'document.json', 'EPCIS document it should come from, up to 16', 'repeat'],
      ...CHECK_SIGNATURE, STATUS, ENVELOPE, MILESTONES,
    ] },
    secret: { does: 'Make a new secret for masking. Keep it apart from the masked file.', guide: 'docs/signing.md#mask', options: [
      ['out', 'secret.txt', 'new file for the secret', 'required'],
    ] },
    mask: { does: 'Replace every identifier by a keyed hash and leave out what is not known to be harmless.', guide: 'docs/signing.md#mask', options: [
      ['file', 'document.json', 'EPCIS document or credential, up to 16', 'required repeat'],
      ...SECRET,
      ['party-map', 'map.json', 'identifiers that may be shown as a DID instead'],
      ENVELOPE, MILESTONES,
    ] },
    prove: { does: 'Which of your identifiers occur in a masked file.', guide: 'docs/signing.md#mask', options: [
      ['masked', 'masked.json', 'the masked file', 'required'],
      ['uri', 'URI', 'identifier to look for', 'repeat'],
      ['original', 'document.json', 'or the documents that hold them, up to 16', 'repeat'],
      SECRET[0],
    ] },
  },

  dl: {
    translate: { does: 'Turn an EPC URN into a GS1 Digital Link, or back.', guide: 'docs/epcis.md#dl', options: [
      ['value', 'identifier', 'the identifier; it can also stand right after translate', 'required'],
      ['to', 'dl|urn', 'wanted form', 'required'],
      ...PREFIX,
    ] },
    validate: { does: 'Check one identifier: form, length and check digit.', guide: 'docs/epcis.md#dl', options: [
      ['value', 'identifier', 'the identifier; it can also stand right after validate', 'required'],
      ...PREFIX,
    ] },
    schemes: { does: 'Which kinds of identifier can be translated.', guide: 'docs/epcis.md#dl', options: [] },
  },

  fold: {
    '': { does: 'The events that hold after every correction and withdrawal, as of a moment.', guide: 'docs/epcis.md#fold', options: [
      DOCS, AT, KNOWN_AT, CONTENT_ORDER,
    ] },
  },
};

const find = (command, name) => commands[command] && Object.hasOwn(commands[command], name) ? commands[command][name] : null;

// What the parser accepts. --json changes nothing: the output is always JSON.
function accepted(command, name) {
  const { options } = find(command, name);
  const names = test => options.filter(test).map(o => o[0]);
  return {
    values: names(o => o[1] !== null),
    bools: ['json', ...names(o => o[1] === null)],
    repeat: names(o => /\brepeat\b/.test(o[3] || '')),
  };
}

const title = (command, name) => ['epcis', command, name].filter(Boolean).join(' ');

function overview(command) {
  const list = Object.entries(commands[command]), width = Math.max(...list.map(([name]) => name.length));
  return [`epcis ${command} <name> [options]`, '',
    ...list.map(([name, { does }]) => `  ${name.padEnd(width)}  ${does}`), '',
    `Options of one: epcis ${command} <name> --help`].join('\n');
}

function details(command, name) {
  const { does, guide, options } = find(command, name);
  const left = options.map(([key, value]) => '--' + key + (value === null ? '' : ' ' + value));
  const width = Math.min(34, Math.max(0, ...left.map(x => x.length)));
  const lines = options.map(([, , text, marks], i) => {
    const note = marks ? ` (${marks.replace(' ', ', ')})` : '';
    const head = '  ' + left[i].padEnd(width) + '  ';
    return left[i].length > width ? '  ' + left[i] + '\n' + ' '.repeat(width + 4) + text + note : head + text + note;
  });
  return [`${title(command, name)}${options.length ? ' [options]' : ''}`, '  ' + does, '', ...lines, ...(lines.length ? [''] : []), 'Guide: ' + guide].join('\n');
}

// The answer to --help, or null when this is not a call for help.
function help(command, args) {
  if (!args.includes('--help') && !args.includes('-h')) return null;
  if (find(command, '')) return details(command, '');
  return args[0] && find(command, args[0]) ? details(command, args[0]) : overview(command);
}

module.exports = { commands, accepted, help };
