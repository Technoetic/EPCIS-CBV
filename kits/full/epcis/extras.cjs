'use strict';

const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { readJSON, readReceipt, receiptText, reviewLine } = require('./input.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { compile, queryDocument } = require('./query.cjs');
const {
  toDigitalLink, toUrn, translate, inspectIdentifier, schemes,
} = require('./digitallink.cjs');
const { wrapDte, verifyDte, maskEvents, verifyConnectivity } = require('./dte.cjs');
const { readSecretFile, writeSecretFile } = require('./masking.cjs');
const {
  queryWindowDisclosure, disclosureForLocalQuery,
  lotCooccurrence, identifierRetirementChain, sensorTraceAnomaly, lineageLeadTime,
} = require('./contracts.cjs');
const { runConformance, validationReceipt, verifyReceipt, openReceipt, blastRadius } = require('./assurance.cjs');
const { withdrawalImpact } = require('./withdrawal.cjs');
const { evidenceCoverage, tableReport } = require('./evidence.cjs');
const { weightedBlastRadius, judge, checkJudgment } = require('./lineage.cjs');
const { readKeyFile, signDataIntegrity, verifyArtifact, trustExitCode } = require('./signing.cjs');
const {
  createTransparencyLog, transparencyReceipt, verifyTransparencyReceipt,
  transparencyConsistencyProof, verifyTransparencyConsistency,
} = require('./transparency.cjs');
const { auditUnitCodes, auditDocumentUnits, convertUnit } = require('./cbv/unit-convert.cjs');
const { statusBasis } = require('./basis.cjs');

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

// A report that can miss something: one line on stderr, and exit 2 if asked.
function outputReview(report, opts) {
  output(report);
  reviewLine(report);
  if (report.reviewRequired && opts['fail-on-review']) process.exitCode = 2;
}

function readFiles(files, min = 1, max = 16) {
  check(!Array.isArray(files) || max === 1 || files.length <= max, 'file', files?.length + ' documents, this tool reads up to ' + max +
    ' at once. Merge small ones (up to 1,000 events each) or leave out what is outside the time window or the lot in question', 'TooLarge');
  check(Array.isArray(files) && files.length >= min && files.length <= max, 'file',
    min === max ? `supply exactly ${min} document` : `supply ${min}..${max} documents`, 'InvalidInput');
  return files.map(file => ({ file, doc: readJSON(file) }));
}

function parseArgs(args, { values = [], bools = [], repeat = [] } = {}) {
  const opts = Object.create(null);
  const reps = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    check(arg.startsWith('--'), 'option', 'unexpected argument: ' + arg, 'InvalidInput');
    const key = arg.slice(2);
    check([...values, ...bools].includes(key), 'option', 'unknown option: ' + arg, 'InvalidInput');
    if (bools.includes(key)) {
      check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
      opts[key] = true;
    } else {
      const value = args[++i];
      check(value !== undefined && !value.startsWith('--'), key, 'value required', 'InvalidInput');
      if (repeat.includes(key)) {
        if (!reps[key]) reps[key] = [];
        reps[key].push(value);
      } else {
        check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
        opts[key] = value;
      }
    }
  }
  return { opts, reps };
}

function gcpOptions(opts, reps) {
  const options = {};
  if (opts['gcp-length'] !== undefined) {
    const n = Number(opts['gcp-length']);
    check(Number.isSafeInteger(n), 'gcp-length', 'expected an integer', 'InvalidInput');
    options.gcpLength = n;
  }
  if (opts['gcp-table'] !== undefined) options.gcpTable = readJSON(opts['gcp-table']);
  if (reps['gcp-prefix'] && reps['gcp-prefix'].length) {
    const table = { ...(options.gcpTable || {}) };
    for (const item of reps['gcp-prefix']) {
      const m = /^(\d{6,12})=(\d{1,2})$/.exec(item);
      check(m, 'gcp-prefix', 'use <6..12-digit prefix>=<GCP length>', 'InvalidInput');
      table[m[1]] = Number(m[2]);
    }
    options.gcpTable = table;
  }
  return options;
}

function runDl(args) {
  check(args.length > 0, 'dl', 'use dl translate|validate|schemes', 'InvalidInput');
  const sub = args[0];
  if (sub === 'schemes') {
    output({ profile: 'epcis/digital-link/1.0', count: schemes().length, schemes: schemes() });
    return;
  }
  check(['translate', 'validate'].includes(sub), 'dl', 'use dl translate|validate|schemes', 'InvalidInput');
  const rest = args.slice(1);
  let positional = null;
  const filtered = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--') && positional === null && i === 0 && sub === 'translate') {
      positional = rest[i]; continue;
    }
    filtered.push(rest[i]);
  }
  const { opts, reps } = parseArgs(filtered, {
    values: ['value', 'to', 'gcp-length', 'gcp-table'], bools: ['json'], repeat: ['gcp-prefix'],
  });
  const value = positional ?? opts.value;
  check(typeof value === 'string' && value.length > 0, 'value', 'supply --value or a positional identifier', 'InvalidInput');
  const gcp = gcpOptions(opts, reps);
  if (sub === 'translate') {
    check(['dl', 'urn'].includes(opts.to), 'to', 'supply --to dl or --to urn', 'InvalidInput');
    try {
      const result = translate(value, { to: opts.to, ...gcp });
      output(result);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      output({ ok: false, code: e.code || 'InvalidInput', reason: e.reason || e.message });
      process.exitCode = 2;
    }
    return;
  }
  const result = inspectIdentifier(value, gcp);
  output(result);
  if (!result.ok) process.exitCode = 2;
}

function runFold(args) {
  const { opts, reps } = parseArgs(args, {
    values: ['file', 'at', 'as-of-record-time'], bools: ['json', 'content-key-order'], repeat: ['file'],
  });
  const files = reps.file || [];
  const docs = readFiles(files).map(x => x.doc);
  const folded = foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'],
    ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) });
  output({
    profile: 'epcis/fold-state/1.0',
    asOf: folded.asOf,
    counts: folded.bitemporal.counts,
    stateDigest: folded.bitemporal.stateDigest,
    effectiveEventIDs: folded.bitemporal.effectiveEventIDs,
    reviewRequired: folded.unresolved.length > 0 || folded.absentOriginals.length > 0,
    effective: folded.effective,
    declarations: folded.raw.filter(e => e.errorDeclaration),
    absentOriginals: folded.absentOriginals,
    unresolvedCorrections: folded.unresolved,
    ignored: folded.bitemporal.ignored,
    unknownRecordTime: folded.bitemporal.unknownRecordTime,
    unresolvedDetails: folded.bitemporal.unresolvedDetails,
    absentOriginalDetails: folded.bitemporal.absentOriginalDetails,
  });
  if (folded.unresolved.length || folded.absentOriginals.length) process.exitCode = 2;
}

function signingOptions(opts) {
  if (opts['sign-key'] === undefined) {
    check(opts['verification-method'] === undefined && opts.created === undefined && opts['proof-purpose'] === undefined,
      'sign-key', '--verification-method, --created and --proof-purpose require --sign-key', 'InvalidInput');
    return {};
  }
  check(opts['verification-method'], 'verification-method', 'supply --verification-method <URI> with --sign-key', 'InvalidInput');
  return {
    signKey: readKeyFile(opts['sign-key'], 'private'),
    verificationMethod: opts['verification-method'],
    ...(opts.created !== undefined ? { created: opts.created } : {}),
    ...(opts['proof-purpose'] !== undefined ? { proofPurpose: opts['proof-purpose'] } : {}),
  };
}

// Options of every command that checks a signature.
const TRUST_VALUES = ['verify-key', 'key-owner', 'at', 'verification-method', 'proof-purpose'];

function verifyKeyOptions(opts) {
  const time = opts.at !== undefined ? { at: opts.at } : {};
  if (opts['verify-key'] === undefined) {
    check(opts['verification-method'] === undefined && opts['proof-purpose'] === undefined && opts['key-owner'] === undefined,
      'verify-key', '--key-owner, --verification-method and --proof-purpose require --verify-key', 'InvalidInput');
    return time;
  }
  return {
    ...time,
    verifyKey: readKeyFile(opts['verify-key'], 'public'),
    ...(opts['key-owner'] !== undefined ? { keyOwner: opts['key-owner'] } : {}),
    ...(opts['proof-purpose'] !== undefined ? { expectedProofPurpose: opts['proof-purpose'] } : {}),
    ...(opts['verification-method'] !== undefined ? { expectedVerificationMethod: opts['verification-method'] } : {}),
  };
}

const MASK_VALUES = ['secret-file'], MASK_BOOLS = ['allow-guessable'];

function maskOptions(opts) {
  return {
    ...(opts['secret-file'] !== undefined ? { secret: readSecretFile(opts['secret-file']) } : {}),
    ...(opts['allow-guessable'] ? { allowGuessable: true } : {}),
  };
}

function runDte(args) {
  check(args.length > 0, 'dte', 'use dte wrap|verify|mask|prove|secret', 'InvalidInput');
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'wrap') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'id', 'issuer', 'issuer-name', 'valid-from', 'valid-until', 'name', 'untp-context',
        'sign-key', 'verification-method', 'created', 'proof-purpose'],
      bools: ['json', 'budget-milestones'], repeat: ['file'],
    });
    check(reps.file && reps.file.length, 'file', 'supply 1..16 EPCIS documents', 'InvalidInput');
    check(opts.id, 'id', 'supply --id <credential URI>', 'InvalidInput');
    check(opts.issuer, 'issuer', 'supply --issuer <DID>', 'InvalidInput');
    check(opts['issuer-name'], 'issuer-name', 'supply --issuer-name <name>', 'InvalidInput');
    const docs = readFiles(reps.file).map(x => x.doc);
    const credential = wrapDte(docs, {
      id: opts.id, issuer: opts.issuer, issuerName: opts['issuer-name'],
      name: opts.name, validFrom: opts['valid-from'], validUntil: opts['valid-until'],
      untpContext: opts['untp-context'],
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...signingOptions(opts),
    });
    output(credential);
    return;
  }
  if (sub === 'verify') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'source', ...TRUST_VALUES],
      bools: ['json', 'envelope', 'budget-milestones', 'require-authenticated'], repeat: ['file', 'source'],
    });
    const files = reps.file || [];
    readFiles(files, 1, 1);
    const credential = readJSON(files[0]);
    const sourceDocs = reps.source && reps.source.length ? readFiles(reps.source).map(x => x.doc) : undefined;
    const report = verifyDte(credential, { ...(sourceDocs ? { documents: sourceDocs } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...verifyKeyOptions(opts) });
    output(report);
    reviewLine(report.advisory || report);
    process.exitCode = trustExitCode(report.advisory || report, opts['require-authenticated']);
    return;
  }
  if (sub === 'secret') {
    const { opts } = parseArgs(rest, { values: ['out'], bools: ['json'] });
    check(opts.out, 'out', 'supply --out <new file>', 'InvalidInput');
    writeSecretFile(opts.out);
    output({ schema: 'epcis/masking-secret/1.0', path: path.resolve(opts.out), bytes: 32, encoding: 'hex',
      use: 'Keep this file and do not send it with the masked file. Whoever has it can test any identifier; without it nobody can check or link the masked file again.' });
    return;
  }
  if (sub === 'mask') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'party-map', ...MASK_VALUES], bools: ['json', 'envelope', 'budget-milestones', ...MASK_BOOLS], repeat: ['file'],
    });
    const files = reps.file || [];
    const docs = readFiles(files).map(x => x.doc);
    const partyMap = opts['party-map'] ? readJSON(opts['party-map']) : {};
    check(partyMap && typeof partyMap === 'object' && !Array.isArray(partyMap), 'party-map',
      'expected a JSON object mapping identifier URI to DID', 'InvalidInput');
    const masked = maskEvents(docs, { partyMap, ...maskOptions(opts),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    output(masked);
    reviewLine(masked.advisory || masked);
    return;
  }
  if (sub === 'prove') {
    const { opts, reps } = parseArgs(rest, {
      values: ['masked', 'original', 'uri', ...MASK_VALUES], bools: ['json'], repeat: ['original', 'uri'],
    });
    check(opts.masked, 'masked', 'supply --masked <masked.json>', 'InvalidInput');
    const masked = readJSON(opts.masked);
    const candidates = reps.uri && reps.uri.length
      ? reps.uri
      : readFiles(reps.original || []).map(x => x.doc);
    const result = verifyConnectivity(masked, candidates, maskOptions(opts));
    output(result);
    if (!result.linked) process.exitCode = 2;
    return;
  }
  throw new ProfileError('dte', 'use dte wrap|verify|mask|prove|secret', 'InvalidInput');
}

function numberOpt(opts, key) {
  if (opts[key] === undefined) return undefined;
  check(typeof opts[key] === 'string' && opts[key].trim().length > 0, key, 'expected a number', 'InvalidInput');
  const n = Number(opts[key]);
  check(Number.isFinite(n), key, 'expected a number', 'InvalidInput');
  return n;
}

function runContracts(args) {
  check(args.length > 0, 'contracts',
    'use contracts lotCooccurrence|identifierRetirementChain|queryWindowDisclosure|sensorTraceAnomaly|lineageLeadTime|conformanceSuite|validationReceipt|verifyReceipt|withdrawalImpact|blastRadius|weightedBlastRadius|judgmentProfile|judgmentStaleness|evidenceCoverage|tableReport|signArtifact|verifyArtifact|transparencyLog|transparencyReceipt|transparencyConsistency|verifyTransparency|convertUnit|auditUnit|statusBasis', 'InvalidInput');
  const name = args[0], rest = args.slice(1);
  if (name === 'conformanceSuite') {
    parseArgs(rest, { bools: ['json'] });
    const result = runConformance();
    output(result);
    if (!result.baseValid || result.passed !== result.cases) process.exitCode = 2;
    return;
  }
  if (name === 'evidenceCoverage') {
    parseArgs(rest, { bools: ['json'] });
    output(evidenceCoverage());
    return;
  }
  if (name === 'tableReport') {
    parseArgs(rest, { bools: ['json'] });
    const result = tableReport();
    output(result);
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (name === 'validationReceipt') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'profile', 'sign-key', 'verification-method', 'created', 'proof-purpose', ...MASK_VALUES],
      bools: ['json', 'mask', ...MASK_BOOLS], repeat: ['file'],
    });
    check(opts.mask || (opts['secret-file'] === undefined && !opts['allow-guessable']), 'mask',
      '--secret-file and --allow-guessable require --mask', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const result = validationReceipt(docs, opts.profile || 'compliant',
      { ...(opts.mask ? { mask: true, maskOptions: maskOptions(opts) } : {}), ...signingOptions(opts) });
    console.log(receiptText(result));
    if (result.receipt.masked) reviewLine(result.receipt.masked);
    if (!result.valid) process.exitCode = 2;
    return;
  }
  if (name === 'verifyReceipt') {
    const { opts, reps } = parseArgs(rest, {
      values: ['receipt', 'file', ...TRUST_VALUES, ...MASK_VALUES],
      bools: ['json', 'allow-legacy', 'require-authenticated'], repeat: ['file'],
    });
    check(opts.receipt, 'receipt', 'supply --receipt <receipt.json>', 'InvalidInput');
    const documents = reps.file ? readFiles(reps.file).map(x => x.doc) : undefined;
    const result = verifyReceipt(readReceipt(opts.receipt), {},
      { ...(documents ? { documents } : {}), ...(opts['allow-legacy'] ? { allowLegacy: true } : {}),
        ...(opts['secret-file'] !== undefined ? { maskOptions: maskOptions(opts) } : {}), ...verifyKeyOptions(opts) });
    output(result);
    reviewLine(result);
    process.exitCode = trustExitCode(result, opts['require-authenticated']);
    return;
  }
  if (name === 'signArtifact') {
    const { opts } = parseArgs(rest, {
      values: ['file', 'sign-key', 'verification-method', 'created', 'proof-purpose'],
      bools: ['json'],
    });
    check(opts.file, 'file', 'supply --file <artifact.json>', 'InvalidInput');
    check(opts['sign-key'], 'sign-key', 'supply --sign-key <key.pem|jwk>', 'InvalidInput');
    const artifact = readReceipt(opts.file);
    output(signDataIntegrity(artifact, signingOptions(opts)));
    return;
  }
  if (name === 'verifyArtifact') {
    const { opts } = parseArgs(rest, {
      values: ['file', ...TRUST_VALUES],
      bools: ['json', 'require-authenticated'],
    });
    check(opts.file, 'file', 'supply --file <signed.json>', 'InvalidInput');
    check(opts['verify-key'], 'verify-key', 'supply --verify-key <pub.pem|jwk>', 'InvalidInput');
    const artifact = readReceipt(opts.file);
    const result = verifyArtifact(artifact, verifyKeyOptions(opts));
    output(result);
    reviewLine(result);
    process.exitCode = trustExitCode(result, opts['require-authenticated']);
    return;
  }
  if (name === 'transparencyLog') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'existing-log', 'timestamp', 'sign-key', 'verification-method', 'created', 'proof-purpose'],
      bools: ['json'], repeat: ['file'],
    });
    const files = reps.file || [];
    check(files.length > 0 || opts['existing-log'] !== undefined, 'file', 'supply at least one --file or --existing-log', 'InvalidInput');
    check(files.length <= 256, 'file', 'supply at most 256 artifacts per call', 'InvalidInput');
    const artifacts = files.map(readReceipt);
    const existingLog = opts['existing-log'] !== undefined ? readReceipt(opts['existing-log']) : undefined;
    const log = createTransparencyLog(artifacts, {
      ...(existingLog !== undefined ? { existingLog } : {}),
      ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
      ...signingOptions(opts),
    });
    output(log);
    reviewLine(log);
    return;
  }
  if (name === 'transparencyReceipt') {
    const { opts } = parseArgs(rest, {
      values: ['log', 'index'], bools: ['json'],
    });
    check(opts.log, 'log', 'supply --log <log.json>', 'InvalidInput');
    const index = numberOpt(opts, 'index');
    check(index !== undefined, 'index', 'supply --index <N>', 'InvalidInput');
    output(transparencyReceipt(readReceipt(opts.log), index));
    return;
  }
  if (name === 'transparencyConsistency') {
    const { opts } = parseArgs(rest, {
      values: ['log', 'old-size'], bools: ['json'],
    });
    check(opts.log, 'log', 'supply --log <log.json>', 'InvalidInput');
    const oldSize = numberOpt(opts, 'old-size');
    check(oldSize !== undefined, 'old-size', 'supply --old-size <M>', 'InvalidInput');
    output(transparencyConsistencyProof(readReceipt(opts.log), oldSize));
    return;
  }
  if (name === 'verifyTransparency') {
    const { opts } = parseArgs(rest, {
      values: ['entry', 'receipt', 'root', 'tree-size', ...TRUST_VALUES,
        'consistency', 'old-size', 'old-root', 'new-size', 'new-root'],
      bools: ['json', 'require-authenticated'],
    });
    const inclusionMode = opts.entry !== undefined || opts.receipt !== undefined;
    const consistencyMode = opts.consistency !== undefined;
    check(inclusionMode !== consistencyMode, 'verifyTransparency',
      'use either --entry + --receipt or --consistency + --old-size/--old-root/--new-size/--new-root', 'InvalidInput');
    if (inclusionMode) {
      check(opts['old-size'] === undefined && opts['old-root'] === undefined &&
        opts['new-size'] === undefined && opts['new-root'] === undefined,
        'verifyTransparency', '--old-size/--old-root/--new-size/--new-root require --consistency', 'InvalidInput');
      check(opts.entry && opts.receipt, 'verifyTransparency', 'supply both --entry and --receipt', 'InvalidInput');
      const treeSize = numberOpt(opts, 'tree-size');
      const result = verifyTransparencyReceipt(readReceipt(opts.entry), readReceipt(opts.receipt),
        { ...(opts.root !== undefined ? { rootHash: opts.root } : {}), ...(treeSize !== undefined ? { treeSize } : {}),
          ...verifyKeyOptions(opts) });
      output(result);
      reviewLine(result);
      process.exitCode = trustExitCode(result, opts['require-authenticated']);
      return;
    }
    check([...TRUST_VALUES, 'root', 'tree-size', 'require-authenticated'].every(k => opts[k] === undefined),
      'verifyTransparency', '--root, --tree-size, --require-authenticated and the options for a signature are only valid with --entry + --receipt', 'InvalidInput');
    const oldSize = numberOpt(opts, 'old-size');
    const newSize = numberOpt(opts, 'new-size');
    check(oldSize !== undefined && newSize !== undefined && opts['old-root'] && opts['new-root'],
      'verifyTransparency', 'supply --consistency, --old-size, --old-root, --new-size and --new-root', 'InvalidInput');
    const result = verifyTransparencyConsistency(oldSize, opts['old-root'], newSize, opts['new-root'],
      readReceipt(opts.consistency));
    output(result);
    if (!result.valid) process.exitCode = 2;
    return;
  }
  if (name === 'convertUnit') {
    const { opts } = parseArgs(rest, {
      values: ['value', 'from', 'to', 'measurement'],
      bools: ['json', 'no-affine'],
    });
    const value = numberOpt(opts, 'value');
    check(value !== undefined && opts.from && opts.to, 'convertUnit',
      'supply --value, --from and --to', 'InvalidInput');
    try {
      output(convertUnit(value, opts.from, opts.to, {
        ...(opts.measurement !== undefined ? { measurement: opts.measurement } : {}),
        ...(opts['no-affine'] ? { allowAffine: false } : {}),
      }));
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      if (['DEPRECATED_UNIT', 'UNKNOWN_UNIT', 'INCOMPATIBLE_DIMENSION',
        'INCOMPATIBLE_MEASUREMENT', 'AFFINE_RATIO_DISALLOWED'].includes(e.code)) {
        output({ ok: false, code: e.code, reason: e.reason || e.message });
        process.exitCode = 2;
        return;
      }
      throw e;
    }
    return;
  }
  if (name === 'auditUnit') {
    const { opts, reps } = parseArgs(rest, {
      values: ['code', 'file'], bools: ['json'], repeat: ['code', 'file'],
    });
    const hasCodes = reps.code && reps.code.length > 0;
    const hasFiles = reps.file && reps.file.length > 0;
    check(hasCodes !== hasFiles, 'auditUnit', 'supply either --code or --file, not both', 'InvalidInput');
    if (hasCodes) {
      const result = auditUnitCodes(reps.code);
      output(result);
      if (!result.ok) process.exitCode = 2;
      return;
    }
    const result = auditDocumentUnits(readFiles(reps.file).map(x => x.doc));
    output(result);
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (name === 'statusBasis') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'at', 'as-of-record-time'],
      bools: ['json', 'no-retracted'], repeat: ['file'],
    });
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    output(statusBasis(docs, {
      root: opts.root,
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['as-of-record-time'] !== undefined ? { recordTime: opts['as-of-record-time'] } : {}),
      ...(opts['no-retracted'] ? { includeRetracted: false } : {}),
    }));
    return;
  }
  if (name === 'withdrawalImpact') {
    const { opts, reps } = parseArgs(rest, {
      values: ['receipt', 'withdrawals', ...TRUST_VALUES], bools: ['json'], repeat: ['receipt', 'withdrawals'],
    });
    check(reps.receipt, 'receipt', 'supply --receipt <receipt.json>', 'InvalidInput');
    const files = reps.receipt;
    check(files.length <= 1000, 'receipt', 'supply 1..1000 receipts', 'InvalidInput');
    const receipts = files.map(file => {
      try {
        const receipt = readReceipt(file);
        openReceipt(receipt);
        return receipt;
      } catch (e) {
        // One bad file among many has to be findable.
        throw new ProfileError(file, e instanceof ProfileError ? e.message : e.code || 'unreadable', e.code);
      }
    });
    const ledgers = reps.withdrawals ? readFiles(reps.withdrawals).map(x => x.doc) : [];
    const result = withdrawalImpact(receipts, { withdrawals: ledgers, ...verifyKeyOptions(opts) });
    result.results = result.results.map(({ index, ...r }) => ({ file: files[index], ...r }));
    output(result);
    reviewLine(result);
    if (result.counts.clear !== result.counts.receipts || result.doubtful) process.exitCode = 2;
    return;
  }
  if (name === 'blastRadius') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'budget', 'exclude'], bools: ['json', 'fail-on-review'], repeat: ['file', 'exclude'],
    });
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const budget = numberOpt(opts, 'budget');
    outputReview(blastRadius(docs, { root: opts.root,
      ...(budget !== undefined ? { budget } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}) }), opts);
    return;
  }
  if (name === 'weightedBlastRadius') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'budget', 'exclude', 'tolerance', 'max-depth'],
      bools: ['json', 'convert-units', 'fail-on-review'], repeat: ['file', 'exclude'],
    });
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const budget = numberOpt(opts, 'budget');
    const tolerance = numberOpt(opts, 'tolerance');
    const maxDepth = numberOpt(opts, 'max-depth');
    outputReview(weightedBlastRadius(docs, { root: opts.root,
      ...(budget !== undefined ? { budget } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(opts['convert-units'] ? { convertUnits: true } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}) }), opts);
    return;
  }
  if (name === 'judgmentProfile') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'profile', 'profile-file', 'budget', 'exclude',
        'sign-key', 'verification-method', 'created', 'proof-purpose', ...MASK_VALUES],
      bools: ['json', 'fail-on-review', ...MASK_BOOLS], repeat: ['file', 'exclude'],
    });
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    check(!(opts.profile && opts['profile-file']), 'profile',
      'supply --profile or --profile-file, not both', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const budget = numberOpt(opts, 'budget');
    outputReview(judge(docs, { root: opts.root,
      profile: opts['profile-file'] ? readJSON(opts['profile-file']) : opts.profile || 'baseline',
      ...(budget !== undefined ? { budget } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}),
      maskOptions: maskOptions(opts),
      ...signingOptions(opts) }), opts);
    return;
  }
  if (name === 'judgmentStaleness') {
    const { opts, reps } = parseArgs(rest, {
      values: ['judgment', 'file', ...TRUST_VALUES, ...MASK_VALUES],
      bools: ['json', 'require-authenticated'], repeat: ['file'],
    });
    check(opts.judgment, 'judgment', 'supply --judgment <judgment.json>', 'InvalidInput');
    const documents = reps.file ? readFiles(reps.file).map(x => x.doc) : undefined;
    const result = checkJudgment(readJSON(opts.judgment),
      { ...(documents ? { documents } : {}), maskOptions: maskOptions(opts), ...verifyKeyOptions(opts) });
    output(result);
    reviewLine(result);
    if (result.status !== 'current' || (opts['require-authenticated'] && !result.authenticated)) process.exitCode = 2;
    return;
  }
  if (name === 'lineageLeadTime' || name === 'criticalPathLeadTime') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'at', 'as-of-record-time'],
      bools: ['json', 'content-key-order'], repeat: ['file'],
    });
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const folded = (opts.at !== undefined || opts['as-of-record-time'] !== undefined)
      ? foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'],
        ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) })
      : history(docs);
    output(lineageLeadTime(folded, opts.root, {
      ...(opts.at !== undefined && opts['as-of-record-time'] === undefined ? { at: opts.at } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
    }));
    return;
  }
  if (name === 'lotCooccurrence') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'ge-event-time', 'lt-event-time', 'min-count', 'rare-threshold',
        'resources', 'at', 'as-of-record-time', 'adjust-max-neighbors', 'adjust-max-ways',
        'adjust-max-rank-drop', 'adjust-score-drop-ratio', 'adjust-vote-weight'],
      bools: ['json', 'adjust', 'content-key-order', 'envelope', 'budget-milestones'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const resources = opts.resources ? opts.resources.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const minCount = numberOpt(opts, 'min-count');
    const rareThreshold = numberOpt(opts, 'rare-threshold');
    let adjust;
    if (opts.adjust) {
      adjust = { enabled: true };
      for (const [flag, key] of [['adjust-max-neighbors', 'maxNeighbors'], ['adjust-max-ways', 'maxWays'],
        ['adjust-max-rank-drop', 'maxRankDrop'], ['adjust-score-drop-ratio', 'maxScoreDropRatio'],
        ['adjust-vote-weight', 'voteWeight']]) {
        const v = numberOpt(opts, flag);
        if (v !== undefined) adjust[key] = v;
      }
    }
    const result = lotCooccurrence(docs, {
      root: opts.root, window, resources,
      ...(minCount !== undefined ? { minCount } : {}),
      ...(rareThreshold !== undefined ? { rareThreshold } : {}),
      ...(adjust !== undefined ? { adjust } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'],
          ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) } } : {}),
    });
    output(result);
    return;
  }
  if (name === 'identifierRetirementChain') {
    const { opts, reps } = parseArgs(rest, {
      values: ['identifier', 'term-group', 'term', 'event-id', 'file'],
      bools: ['json', 'envelope'], repeat: ['file'],
    });
    const input = {};
    if (opts.identifier !== undefined) input.identifier = opts.identifier;
    if (opts.term !== undefined) input.term = { group: opts['term-group'], value: opts.term };
    if (opts['event-id'] !== undefined) input.eventID = opts['event-id'];
    check(Object.keys(input).length > 0, 'contracts',
      'supply --identifier, --term or --event-id', 'InvalidInput');
    const docs = reps.file && reps.file.length ? readFiles(reps.file).map(x => x.doc) : [];
    const result = identifierRetirementChain(input, { documents: docs,
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}) });
    output(result);
    return;
  }
  if (name === 'queryWindowDisclosure') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'where', 'at', 'as-of-record-time'],
      bools: ['effective', 'json', 'envelope', 'budget-milestones'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const where = opts.where ? readJSON(opts.where) : {};
    const h = (opts.at !== undefined || opts['as-of-record-time'] !== undefined)
      ? foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'] })
      : history(docs);
    if (opts.effective) check(!h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view', 'InvalidInput');
    const events = opts.effective ? h.effective : h.raw;
    const resultEvents = compile(where)(events);
    const doc = queryDocument(h.context, resultEvents);
    doc.disclosure = disclosureForLocalQuery(where, events, resultEvents, { effective: !!opts.effective,
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    output(doc);
    return;
  }
  if (name === 'sensorTraceAnomaly') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'ge-event-time', 'lt-event-time', 'window-size', 'step', 'k',
        'distance', 'normalize', 'min-points', 'threshold', 'time-gap-factor', 'at', 'as-of-record-time',
        'score-band-high', 'score-band-medium', 'calibration', 'method', 'warmup', 'min-shift', 'scale-floor'],
      bools: ['json', 'classify', 'score-axes', 'content-key-order', 'envelope', 'interval-weighted'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const numeric = {};
    for (const key of ['window-size', 'step', 'k', 'min-points', 'threshold', 'time-gap-factor',
      'warmup', 'min-shift', 'scale-floor']) {
      const v = numberOpt(opts, key);
      if (v !== undefined) numeric[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
    let scoreBands;
    if (opts['score-band-high'] !== undefined || opts['score-band-medium'] !== undefined) {
      scoreBands = { high: numberOpt(opts, 'score-band-high'), medium: numberOpt(opts, 'score-band-medium') };
    }
    const calibration = opts.calibration ? readJSON(opts.calibration) : undefined;
    const result = sensorTraceAnomaly(docs, {
      root: opts.root, window,
      distance: opts.distance, normalize: opts.normalize,
      ...(opts.method !== undefined ? { method: opts.method } : {}),
      ...numeric,
      ...(opts.classify ? { classify: true } : {}),
      ...(opts['score-axes'] ? { scoreAxes: true } : {}),
      ...(opts['interval-weighted'] ? { intervalWeighted: true } : {}),
      ...(scoreBands !== undefined ? { scoreBands } : {}),
      ...(calibration !== undefined ? { calibration } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'],
          ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) } } : {}),
    });
    output(result);
    return;
  }
  throw new ProfileError('contracts', 'unknown contract: ' + name, 'InvalidInput');
}

function runExtra(command, args) {
  if (command === 'dl') return runDl(args);
  if (command === 'fold') return runFold(args);
  if (command === 'dte') return runDte(args);
  if (command === 'contracts') return runContracts(args);
  throw new ProfileError('epcis', 'unknown command', 'InvalidInput');
}

module.exports = { runExtra, runDl, runFold, runDte, runContracts };
