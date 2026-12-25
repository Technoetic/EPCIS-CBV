'use strict';

// Opt-in SCITT-inspired append-only Merkle transparency log & receipts (v0.14.0).
// Patterns adapted from IETF SCITT Architecture (RFC 9943), SCITT Receipts
// (RFC 9942), and RFC 6962 / RFC 9162 domain-separated SHA-256 Merkle trees.
// Zero external dependencies; completely offline (no transparency service call).

const crypto = require('node:crypto');
const { check, ProfileError, instant } = require('./profile.cjs');
const {
  jcsCanonicalize, jcsSha256Hex, loadPublicKey, signDataIntegrity, verifyDataIntegrity,
} = require('./signing.cjs');

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const HEX64 = /^[0-9a-f]{64}$/;
const SHA256_PREFIXED = /^sha256:([0-9a-f]{64})$/;

const TRANSPARENCY_LIMITS = Object.freeze([
  'An offline transparency log receipt proves inclusion in the supplied log snapshot and append-only consistency against an earlier root; it does not contact an external SCITT transparency service.',
  'Without an independent witness or monitor comparing signed tree heads across observers, an offline log operator could present split views to different verifiers.',
  'Log inclusion records when and in what order an artifact was logged; it does not prove that the recorded physical movement occurred.',
]);

function sha256Buf(parts) {
  const h = crypto.createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
}

function hashLeaf(statement) {
  const canonical = Buffer.from(jcsCanonicalize(statement), 'utf8');
  return sha256Buf([LEAF_PREFIX, canonical]);
}

function hashNode(left, right) {
  return sha256Buf([NODE_PREFIX, left, right]);
}

function parsePrefixedDigest(value, field) {
  check(typeof value === 'string', field, 'expected a sha256:<64-hex> digest', 'InvalidInput');
  const m = SHA256_PREFIXED.exec(value);
  check(m, field, 'expected a sha256:<64-hex> digest', 'InvalidInput');
  return Buffer.from(m[1], 'hex');
}

function formatDigest(buf) {
  return 'sha256:' + buf.toString('hex');
}

function largestPowerOfTwoLessThan(n) {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function merkleTreeHash(leafHashes) {
  const n = leafHashes.length;
  if (n === 0) return sha256Buf([Buffer.alloc(0)]);
  if (n === 1) return leafHashes[0];
  const k = largestPowerOfTwoLessThan(n);
  return hashNode(merkleTreeHash(leafHashes.slice(0, k)), merkleTreeHash(leafHashes.slice(k)));
}

function buildInclusionAuditPath(index, leafHashes) {
  const n = leafHashes.length;
  if (n === 1) return [];
  const k = largestPowerOfTwoLessThan(n);
  if (index < k) {
    return [
      ...buildInclusionAuditPath(index, leafHashes.slice(0, k)),
      merkleTreeHash(leafHashes.slice(k)),
    ];
  }
  return [
    ...buildInclusionAuditPath(index - k, leafHashes.slice(k)),
    merkleTreeHash(leafHashes.slice(0, k)),
  ];
}

function verifyInclusionPath(leafHashBuf, leafIndex, treeSize, rootHashBuf, auditPathBufs) {
  if (!Number.isSafeInteger(treeSize) || treeSize < 1) return false;
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= treeSize) return false;
  let fn = BigInt(leafIndex);
  let sn = BigInt(treeSize - 1);
  let r = leafHashBuf;
  for (const p of auditPathBufs) {
    if (sn === 0n) return false;
    if ((fn & 1n) === 1n || fn === sn) {
      r = hashNode(p, r);
      while ((fn & 1n) === 0n && fn !== 0n) {
        fn >>= 1n;
        sn >>= 1n;
      }
    } else {
      r = hashNode(r, p);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && crypto.timingSafeEqual(r, rootHashBuf);
}

function consistencySubproof(m, leafHashes, completeSubtree) {
  const n = leafHashes.length;
  if (m === n) return completeSubtree ? [] : [merkleTreeHash(leafHashes)];
  const k = largestPowerOfTwoLessThan(n);
  if (m <= k) {
    return [
      ...consistencySubproof(m, leafHashes.slice(0, k), completeSubtree),
      merkleTreeHash(leafHashes.slice(k)),
    ];
  }
  return [
    ...consistencySubproof(m - k, leafHashes.slice(k), false),
    merkleTreeHash(leafHashes.slice(0, k)),
  ];
}

function buildConsistencyPath(oldSize, leafHashes) {
  const newSize = leafHashes.length;
  check(Number.isSafeInteger(oldSize) && oldSize >= 1 && oldSize <= newSize,
    'oldSize', `expected an integer 1..${newSize}`, 'InvalidInput');
  if (oldSize === newSize) return [];
  return consistencySubproof(oldSize, leafHashes, true);
}

function isPowerOfTwo(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  const b = BigInt(n);
  return (b & (b - 1n)) === 0n;
}

function verifyConsistencyPath(oldSize, oldRootBuf, newSize, newRootBuf, pathBufs) {
  if (!Number.isSafeInteger(oldSize) || !Number.isSafeInteger(newSize) ||
      oldSize < 1 || newSize < oldSize) return false;
  if (oldSize === newSize) {
    return pathBufs.length === 0 && crypto.timingSafeEqual(oldRootBuf, newRootBuf);
  }
  if (pathBufs.length === 0) return false;
  const proof = isPowerOfTwo(oldSize) ? [oldRootBuf, ...pathBufs] : [...pathBufs];
  let fn = BigInt(oldSize - 1);
  let sn = BigInt(newSize - 1);
  while ((fn & 1n) === 1n) {
    fn >>= 1n;
    sn >>= 1n;
  }
  let fr = proof[0];
  let sr = proof[0];
  for (let i = 1; i < proof.length; i++) {
    const c = proof[i];
    if (sn === 0n) return false;
    if ((fn & 1n) === 1n || fn === sn) {
      fr = hashNode(c, fr);
      sr = hashNode(c, sr);
      while ((fn & 1n) === 0n && fn !== 0n) {
        fn >>= 1n;
        sn >>= 1n;
      }
    } else {
      sr = hashNode(sr, c);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n &&
    crypto.timingSafeEqual(fr, oldRootBuf) &&
    crypto.timingSafeEqual(sr, newRootBuf);
}

// ---------------------------------------------------------------------------
// High-level log, receipt and consistency proof contracts
// ---------------------------------------------------------------------------

function normalizeStatement(artifact) {
  check(artifact !== undefined && artifact !== null && typeof artifact === 'object',
    'artifact', 'expected a JSON object or array to append to the transparency log', 'InvalidInput');
  return structuredClone(artifact);
}

function entryLeafHashes(log) {
  check(log && typeof log === 'object' && log.schema === 'epcis/transparency-log/1.0',
    'log', 'expected an epcis/transparency-log/1.0 object', 'InvalidInput');
  check(log.hashAlgorithm === 'sha256', 'log.hashAlgorithm', 'only sha256 transparency logs are supported', 'InvalidInput');
  check(Array.isArray(log.entries), 'log.entries', 'expected an array of log entries', 'InvalidInput');
  check(log.treeSize === log.entries.length, 'log.treeSize', 'log treeSize does not match entries.length', 'InvalidInput');
  const hashes = [];
  for (let i = 0; i < log.entries.length; i++) {
    const entry = log.entries[i];
    check(entry && typeof entry === 'object' && entry.index === i,
      `log.entries[${i}]`, 'log entries must be densely indexed starting at 0', 'InvalidInput');
    const computed = hashLeaf(entry.statement);
    check(entry.leafHash === formatDigest(computed),
      `log.entries[${i}].leafHash`, 'entry leafHash does not match canonical statement', 'InvalidInput');
    const expectedArtifactDigest = 'sha256:' + jcsSha256Hex(entry.statement);
    check(entry.artifactDigest === expectedArtifactDigest,
      `log.entries[${i}].artifactDigest`, 'entry artifactDigest does not match canonical statement', 'InvalidInput');
    hashes.push(computed);
  }
  const computedRoot = formatDigest(merkleTreeHash(hashes));
  check(log.rootHash === computedRoot, 'log.rootHash', 'log rootHash does not match Merkle root of entries', 'InvalidInput');
  return hashes;
}

function createTransparencyLog(artifacts = [], options = {}) {
  check(Array.isArray(artifacts), 'artifacts', 'expected an array of artifacts', 'InvalidInput');
  let baseEntries = [];
  if (options.existingLog !== undefined) {
    entryLeafHashes(options.existingLog);
    baseEntries = options.existingLog.entries.map(e => structuredClone(e));
  }
  const timestamp = options.timestamp === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.timestamp;
  instant(timestamp, 'timestamp');

  const entries = [...baseEntries];
  for (const artifact of artifacts) {
    const statement = normalizeStatement(artifact);
    const leafHash = formatDigest(hashLeaf(statement));
    entries.push({
      index: entries.length,
      recordedAt: timestamp,
      artifactSchema: typeof statement.schema === 'string'
        ? statement.schema
        : (Array.isArray(statement.type) ? statement.type.join(',') : (typeof statement.type === 'string' ? statement.type : null)),
      artifactDigest: 'sha256:' + jcsSha256Hex(statement),
      leafHash,
      statement,
    });
  }
  const leafHashes = entries.map(e => parsePrefixedDigest(e.leafHash, 'leafHash'));
  const rootHash = formatDigest(merkleTreeHash(leafHashes));
  const treeHead = {
    schema: 'epcis/transparency-tree-head/1.0',
    treeSize: entries.length,
    rootHash,
    timestamp,
  };
  let signedTreeHead = null;
  if (options.signKey !== undefined || options.privateKey !== undefined) {
    signedTreeHead = signDataIntegrity(treeHead, {
      privateKey: options.privateKey ?? options.signKey,
      verificationMethod: options.verificationMethod,
      created: options.created === undefined ? timestamp : options.created,
      proofPurpose: options.proofPurpose,
    });
  }
  return {
    schema: 'epcis/transparency-log/1.0',
    hashAlgorithm: 'sha256',
    domainSeparation: { leaf: '0x00', node: '0x01' },
    treeSize: entries.length,
    rootHash,
    entries,
    ...(signedTreeHead ? { signedTreeHead } : {}),
    limits: [...TRANSPARENCY_LIMITS],
  };
}

function transparencyReceipt(log, index) {
  const leafHashes = entryLeafHashes(log);
  check(leafHashes.length > 0, 'log', 'cannot issue an inclusion receipt for an empty log', 'InvalidInput');
  check(Number.isSafeInteger(index) && index >= 0 && index < leafHashes.length,
    'index', `expected an integer 0..${leafHashes.length - 1}`, 'InvalidInput');
  const auditPath = buildInclusionAuditPath(index, leafHashes).map(b => b.toString('hex'));
  const entry = log.entries[index];
  return {
    schema: 'epcis/transparency-receipt/1.0',
    hashAlgorithm: 'sha256',
    leafIndex: index,
    treeSize: leafHashes.length,
    leafHash: entry.leafHash,
    artifactDigest: entry.artifactDigest,
    rootHash: log.rootHash,
    auditPath,
    ...(log.signedTreeHead ? { signedTreeHead: structuredClone(log.signedTreeHead) } : {}),
    limits: [...TRANSPARENCY_LIMITS],
  };
}

function verifyTransparencyReceipt(artifact, receipt, options = {}) {
  const pubKey = (options.verifyKey !== undefined || options.publicKey !== undefined)
    ? loadPublicKey(options.publicKey ?? options.verifyKey) : null;
  const errors = [];
  const fail = (code, detail) => errors.push({ code, detail });
  if (!receipt || typeof receipt !== 'object' || receipt.schema !== 'epcis/transparency-receipt/1.0') {
    fail('INVALID_RECEIPT', 'expected an epcis/transparency-receipt/1.0 object');
    return { schema: 'epcis/transparency-verification/1.0', valid: false, inclusion: false,
      signature: pubKey !== null ? 'not-checked' : 'absent', errors, limits: [...TRANSPARENCY_LIMITS] };
  }
  if (receipt.hashAlgorithm !== 'sha256') {
    fail('UNSUPPORTED_HASH_ALGORITHM', 'receipt.hashAlgorithm must be sha256');
  }
  let leafHashBuf = null;
  let claimedLeafBuf = null;
  let rootHashBuf = null;
  let expectedArtifactDigest = null;
  try {
    const normalized = normalizeStatement(artifact);
    leafHashBuf = hashLeaf(normalized);
    expectedArtifactDigest = 'sha256:' + jcsSha256Hex(normalized);
  } catch (e) {
    fail('INVALID_ARTIFACT', e.reason || e.message);
  }
  if (expectedArtifactDigest !== null && receipt.artifactDigest !== expectedArtifactDigest) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'supplied artifact digest does not match receipt.artifactDigest');
  }
  try {
    claimedLeafBuf = parsePrefixedDigest(receipt.leafHash, 'receipt.leafHash');
  } catch (e) {
    fail('INVALID_LEAF_HASH', e.reason || e.message);
  }
  try {
    rootHashBuf = parsePrefixedDigest(receipt.rootHash, 'receipt.rootHash');
  } catch (e) {
    fail('INVALID_ROOT_HASH', e.reason || e.message);
  }
  if (leafHashBuf && claimedLeafBuf && !crypto.timingSafeEqual(leafHashBuf, claimedLeafBuf)) {
    fail('LEAF_HASH_MISMATCH', 'supplied artifact does not match receipt.leafHash');
  }
  const pathBufs = [];
  if (!Array.isArray(receipt.auditPath)) {
    fail('INVALID_AUDIT_PATH', 'receipt.auditPath must be an array of 64-char hex hashes');
  } else {
    for (let i = 0; i < receipt.auditPath.length; i++) {
      const item = receipt.auditPath[i];
      if (typeof item !== 'string' || !HEX64.test(item)) {
        fail('INVALID_AUDIT_PATH', `auditPath[${i}] must be a 64-character lowercase hex string`);
        break;
      }
      pathBufs.push(Buffer.from(item, 'hex'));
    }
  }
  let inclusion = false;
  if (errors.length === 0 && leafHashBuf && rootHashBuf) {
    inclusion = verifyInclusionPath(leafHashBuf, receipt.leafIndex, receipt.treeSize, rootHashBuf, pathBufs);
    if (!inclusion) fail('INCLUSION_PROOF_INVALID', 'Merkle inclusion proof does not reproduce receipt.rootHash');
  }

  let signature = receipt.signedTreeHead ? 'unverified' : 'absent';
  if (pubKey !== null) {
    if (!receipt.signedTreeHead) {
      signature = 'absent';
      fail('MISSING_SIGNED_TREE_HEAD', 'verifyKey was supplied, but receipt has no signedTreeHead');
    } else {
      const sth = receipt.signedTreeHead;
      if (sth.schema !== 'epcis/transparency-tree-head/1.0' ||
          sth.rootHash !== receipt.rootHash || sth.treeSize !== receipt.treeSize) {
        signature = 'invalid';
        fail('TREE_HEAD_MISMATCH', 'signedTreeHead rootHash or treeSize disagrees with receipt');
      } else {
        const sigRes = verifyDataIntegrity(sth, {
          publicKey: pubKey,
          expectedProofPurpose: options.expectedProofPurpose,
          expectedVerificationMethod: options.expectedVerificationMethod,
        });
        signature = sigRes.verified ? 'verified' : 'invalid';
        if (!sigRes.verified) {
          fail('INVALID_TREE_HEAD_SIGNATURE', sigRes.errors.map(e => e.code).join(', ') || 'signature verification failed');
        }
      }
    }
  }
  return {
    schema: 'epcis/transparency-verification/1.0',
    valid: errors.length === 0,
    inclusion,
    signature,
    leafIndex: receipt.leafIndex ?? null,
    treeSize: receipt.treeSize ?? null,
    rootHash: receipt.rootHash ?? null,
    errors,
    limits: [...TRANSPARENCY_LIMITS],
  };
}

function transparencyConsistencyProof(log, oldSize) {
  const leafHashes = entryLeafHashes(log);
  const path = buildConsistencyPath(oldSize, leafHashes).map(b => b.toString('hex'));
  const oldRoot = formatDigest(merkleTreeHash(leafHashes.slice(0, oldSize)));
  return {
    schema: 'epcis/transparency-consistency/1.0',
    hashAlgorithm: 'sha256',
    oldSize,
    oldRoot,
    newSize: leafHashes.length,
    newRoot: log.rootHash,
    consistencyPath: path,
    limits: [...TRANSPARENCY_LIMITS],
  };
}

function verifyTransparencyConsistency(oldSize, oldRoot, newSize, newRoot, proof) {
  const errors = [];
  const fail = (code, detail) => errors.push({ code, detail });
  if (!proof || typeof proof !== 'object' || proof.schema !== 'epcis/transparency-consistency/1.0') {
    fail('INVALID_CONSISTENCY_PROOF', 'expected an epcis/transparency-consistency/1.0 object');
    return { schema: 'epcis/transparency-consistency-verification/1.0', valid: false, consistent: false,
      errors, limits: [...TRANSPARENCY_LIMITS] };
  }
  if (proof.hashAlgorithm !== 'sha256') {
    fail('UNSUPPORTED_HASH_ALGORITHM', 'consistency proof hashAlgorithm must be sha256');
  }
  let oldBuf = null, newBuf = null;
  try { oldBuf = parsePrefixedDigest(oldRoot, 'oldRoot'); } catch (e) { fail('INVALID_OLD_ROOT', e.reason || e.message); }
  try { newBuf = parsePrefixedDigest(newRoot, 'newRoot'); } catch (e) { fail('INVALID_NEW_ROOT', e.reason || e.message); }
  if (proof.oldSize !== oldSize || proof.newSize !== newSize) {
    fail('SIZE_MISMATCH', 'consistency proof sizes disagree with caller checkpoint sizes');
  }
  if (proof.oldRoot !== oldRoot || proof.newRoot !== newRoot) {
    fail('ROOT_MISMATCH', 'consistency proof roots disagree with caller checkpoint roots');
  }
  const pathBufs = [];
  if (!Array.isArray(proof.consistencyPath)) {
    fail('INVALID_CONSISTENCY_PATH', 'consistencyPath must be an array of 64-char hex hashes');
  } else {
    for (let i = 0; i < proof.consistencyPath.length; i++) {
      const item = proof.consistencyPath[i];
      if (typeof item !== 'string' || !HEX64.test(item)) {
        fail('INVALID_CONSISTENCY_PATH', `consistencyPath[${i}] must be a 64-character lowercase hex string`);
        break;
      }
      pathBufs.push(Buffer.from(item, 'hex'));
    }
  }
  let consistent = false;
  if (errors.length === 0 && oldBuf && newBuf) {
    consistent = verifyConsistencyPath(oldSize, oldBuf, newSize, newBuf, pathBufs);
    if (!consistent) fail('CONSISTENCY_PROOF_INVALID', 'Merkle consistency proof fails append-only prefix check');
  }
  return {
    schema: 'epcis/transparency-consistency-verification/1.0',
    valid: errors.length === 0,
    consistent,
    oldSize,
    newSize,
    oldRoot,
    newRoot,
    errors,
    limits: [...TRANSPARENCY_LIMITS],
  };
}

module.exports = {
  hashLeaf,
  hashNode,
  merkleTreeHash,
  buildInclusionAuditPath,
  verifyInclusionPath,
  buildConsistencyPath,
  verifyConsistencyPath,
  createTransparencyLog,
  transparencyReceipt,
  verifyTransparencyReceipt,
  transparencyConsistencyProof,
  verifyTransparencyConsistency,
  TRANSPARENCY_LIMITS,
};
