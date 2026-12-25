'use strict';

// Opt-in offline cryptographic signing and verification (v0.14.0).
// Implements RFC 8785 (JSON Canonicalization Scheme, JCS), multibase Base58btc,
// and W3C VC Data Integrity 1.0 / eddsa-jcs-2022 using Node 22+ built-in
// node:crypto Ed25519 primitives with zero external runtime dependencies.
//
// Nothing here runs unless a caller supplies a key or invokes sign/verify.
// No URL, DID document, revocation list or remote key registry is fetched.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { check, ProfileError, instant, uri } = require('./profile.cjs');

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = Object.freeze(Object.fromEntries(
  [...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]),
));
const MAX_KEY_BYTES = 64 * 1024;
const ED25519_SIG_BYTES = 64;

const SIGNING_LIMITS = Object.freeze([
  'Cryptographic verification checks the Ed25519 signature against the caller-supplied public key offline; it does not resolve DID documents or verify key ownership.',
  'A valid signature proves the artifact has not been modified since signing by the holder of the matching private key; it does not certify GS1 compliance, key non-revocation or physical movement.',
]);

// ---------------------------------------------------------------------------
// 1. RFC 8785 JSON Canonicalization Scheme (JCS)
// ---------------------------------------------------------------------------

function compareUtf16(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializeJcsString(str) {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    // Reject lone UTF-16 surrogates (I-JSON / RFC 8785 §3.2.2.2) so UTF-8 encoding is unambiguous.
    if (code >= 0xd800 && code <= 0xdbff) {
      check(i + 1 < str.length, 'jcs', 'lone high UTF-16 surrogate cannot be canonicalized', 'InvalidInput');
      const next = str.charCodeAt(i + 1);
      check(next >= 0xdc00 && next <= 0xdfff, 'jcs', 'lone high UTF-16 surrogate cannot be canonicalized', 'InvalidInput');
      out += str[i] + str[i + 1];
      i++;
      continue;
    }
    check(code < 0xdc00 || code > 0xdfff, 'jcs', 'lone low UTF-16 surrogate cannot be canonicalized', 'InvalidInput');
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code < 0x20) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += str[i];
  }
  return out + '"';
}

function jcsCanonicalize(value, seen = new WeakSet()) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    check(Number.isFinite(value), 'jcs', 'NaN and Infinity are not valid RFC 8785 JSON numbers', 'InvalidInput');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'string') return serializeJcsString(value);
  check(kind === 'object', 'jcs', 'unsupported value type in RFC 8785 canonicalization: ' + kind, 'InvalidInput');
  check(!seen.has(value), 'jcs', 'circular reference cannot be canonicalized', 'InvalidInput');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i++) {
        check(value[i] !== undefined, 'jcs', 'array element at index ' + i + ' is undefined', 'InvalidInput');
        items.push(jcsCanonicalize(value[i], seen));
      }
      return '[' + items.join(',') + ']';
    }
    check(isPlainObject(value), 'jcs', 'expected a plain JSON object for RFC 8785 canonicalization', 'InvalidInput');
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort(compareUtf16);
    const parts = [];
    for (const k of keys) {
      parts.push(serializeJcsString(k) + ':' + jcsCanonicalize(value[k], seen));
    }
    return '{' + parts.join(',') + '}';
  } finally {
    seen.delete(value);
  }
}

function jcsSha256(value) {
  return crypto.createHash('sha256').update(Buffer.from(jcsCanonicalize(value), 'utf8')).digest();
}

function jcsSha256Hex(value) {
  return jcsSha256(value).toString('hex');
}

// ---------------------------------------------------------------------------
// 2. Multibase Base58btc (W3C Data Integrity proofValue encoding)
// ---------------------------------------------------------------------------

function encodeBase58btc(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  check(buf.length > 0, 'base58btc', 'expected a non-empty byte buffer', 'InvalidInput');
  let leadingZeros = 0;
  while (leadingZeros < buf.length && buf[leadingZeros] === 0) leadingZeros++;
  let value = 0n;
  for (let i = leadingZeros; i < buf.length; i++) value = (value << 8n) | BigInt(buf[i]);
  let encoded = '';
  while (value > 0n) {
    const rem = Number(value % 58n);
    encoded = BASE58_ALPHABET[rem] + encoded;
    value /= 58n;
  }
  return '1'.repeat(leadingZeros) + encoded;
}

function decodeBase58btc(text) {
  check(typeof text === 'string' && text.length > 0, 'base58btc', 'expected a non-empty base58btc string', 'InvalidInput');
  let leadingOnes = 0;
  while (leadingOnes < text.length && text[leadingOnes] === '1') leadingOnes++;
  let value = 0n;
  for (let i = leadingOnes; i < text.length; i++) {
    const digit = BASE58_MAP[text[i]];
    check(digit !== undefined, 'base58btc', 'invalid base58btc character at index ' + i, 'InvalidInput');
    value = value * 58n + digit;
  }
  const bytes = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  return Buffer.concat([Buffer.alloc(leadingOnes), Buffer.from(bytes)]);
}

function encodeMultibaseBase58btc(bytes) {
  return 'z' + encodeBase58btc(bytes);
}

function decodeMultibaseBase58btc(text) {
  check(typeof text === 'string' && text.length >= 2 && text[0] === 'z',
    'proofValue', 'expected a multibase base58btc string starting with z', 'InvalidInput');
  return decodeBase58btc(text.slice(1));
}

// ---------------------------------------------------------------------------
// 3. Ed25519 key handling (PEM, JWK or KeyObject — zero external deps)
// ---------------------------------------------------------------------------

function createEd25519KeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyJwk: privateKey.export({ format: 'jwk' }),
    publicKeyJwk: publicKey.export({ format: 'jwk' }),
    privateKey,
    publicKey,
  };
}

function parseKeyInput(input, expectedType, fieldName) {
  check(input !== undefined && input !== null, fieldName, `supply an Ed25519 ${expectedType} key`, 'InvalidInput');
  let keyObj;
  try {
    if (crypto.KeyObject && input instanceof crypto.KeyObject) {
      keyObj = input;
    } else if (typeof input === 'string' || Buffer.isBuffer(input)) {
      const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
      const trimmed = text.trim();
      if (trimmed.startsWith('{')) {
        const jwk = JSON.parse(trimmed);
        check(isPlainObject(jwk), fieldName, `invalid Ed25519 ${expectedType} JWK`, 'InvalidInput');
        if (expectedType === 'public') {
          check(!Object.hasOwn(jwk, 'd'), fieldName, 'expected a public JWK without private component d', 'InvalidInput');
        }
        keyObj = expectedType === 'private'
          ? crypto.createPrivateKey({ key: jwk, format: 'jwk' })
          : crypto.createPublicKey({ key: jwk, format: 'jwk' });
      } else {
        if (expectedType === 'public') {
          check(!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(trimmed), fieldName,
            'expected a public key, not a private key', 'InvalidInput');
        }
        keyObj = expectedType === 'private'
          ? crypto.createPrivateKey(trimmed)
          : crypto.createPublicKey(trimmed);
      }
    } else if (isPlainObject(input)) {
      if (expectedType === 'public') {
        check(!Object.hasOwn(input, 'd'), fieldName, 'expected a public JWK without private component d', 'InvalidInput');
      }
      keyObj = expectedType === 'private'
        ? crypto.createPrivateKey({ key: input, format: 'jwk' })
        : crypto.createPublicKey({ key: input, format: 'jwk' });
    } else {
      throw new Error('unsupported key representation');
    }
  } catch (e) {
    if (e instanceof ProfileError) throw e;
    throw new ProfileError(fieldName, `invalid Ed25519 ${expectedType} key`, 'InvalidInput');
  }
  check(keyObj.type === expectedType, fieldName, `expected a ${expectedType} key`, 'InvalidInput');
  check(keyObj.asymmetricKeyType === 'ed25519', fieldName, 'only Ed25519 keys are supported for eddsa-jcs-2022', 'InvalidInput');
  return keyObj;
}

function loadPrivateKey(input) {
  return parseKeyInput(input, 'private', 'signKey');
}

function loadPublicKey(input) {
  return parseKeyInput(input, 'public', 'verifyKey');
}

function readKeyFile(filePath, expectedType) {
  check(typeof filePath === 'string' && filePath.length > 0, expectedType === 'private' ? 'sign-key' : 'verify-key',
    'supply a key file path', 'InvalidInput');
  let stat;
  try { stat = fs.statSync(filePath); } catch {
    throw new ProfileError(filePath, 'key file not found', 'InvalidInput');
  }
  check(stat.isFile() && stat.size > 0 && stat.size <= MAX_KEY_BYTES, filePath,
    'key file must be a non-empty file at most 64 KiB', 'InvalidInput');
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseKeyInput(raw, expectedType, expectedType === 'private' ? 'signKey' : 'verifyKey');
}

// ---------------------------------------------------------------------------
// 4. W3C VC Data Integrity 1.0 — eddsa-jcs-2022
// ---------------------------------------------------------------------------

function checkAbsoluteUri(value, field) {
  check(typeof value === 'string' && value.length > 0 && URL.canParse(value),
    field, 'expected an absolute URI', 'InvalidInput');
  uri(value, field);
}

function signDataIntegrity(document, options = {}) {
  check(isPlainObject(document), 'document', 'expected a plain JSON object to sign', 'InvalidInput');
  check(document.proof === undefined, 'document.proof',
    'document already carries a proof; remove it before re-signing', 'Conflict');
  const key = loadPrivateKey(options.privateKey ?? options.signKey);
  const verificationMethod = options.verificationMethod;
  checkAbsoluteUri(verificationMethod, 'verificationMethod');
  const proofPurpose = options.proofPurpose === undefined ? 'assertionMethod' : options.proofPurpose;
  check(typeof proofPurpose === 'string' && proofPurpose.length > 0 && !/\s/.test(proofPurpose),
    'proofPurpose', 'expected a non-empty proofPurpose token', 'InvalidInput');
  const created = options.created === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.created;
  instant(created, 'created');

  const unsecured = structuredClone(document);
  const proofConfig = {
    type: 'DataIntegrityProof',
    cryptosuite: 'eddsa-jcs-2022',
    created,
    verificationMethod,
    proofPurpose,
  };
  if (unsecured['@context'] !== undefined) {
    proofConfig['@context'] = structuredClone(unsecured['@context']);
  }

  // W3C vc-di-eddsa §3.3.4 Hashing (eddsa-jcs-2022):
  // hashData = SHA-256(JCS(proofConfig)) || SHA-256(JCS(unsecuredDocument))
  const hashData = Buffer.concat([jcsSha256(proofConfig), jcsSha256(unsecured)]);
  const signature = crypto.sign(null, hashData, key);
  const proof = {
    ...proofConfig,
    proofValue: encodeMultibaseBase58btc(signature),
  };
  return { ...unsecured, proof };
}

function verifyDataIntegrity(signedDocument, options = {}) {
  const pubKey = loadPublicKey(options.publicKey ?? options.verifyKey);
  const errors = [];
  const fail = (code, detail) => errors.push({ code, detail });

  if (!isPlainObject(signedDocument)) {
    fail('INVALID_DOCUMENT', 'expected a plain JSON object');
    return {
      schema: 'epcis/signature-verification/1.0',
      verified: false,
      cryptosuite: null,
      verificationMethod: null,
      proofPurpose: null,
      created: null,
      errors,
      limits: [...SIGNING_LIMITS],
    };
  }

  const { proof, ...unsecured } = signedDocument;
  if (!isPlainObject(proof)) {
    fail('MISSING_PROOF', 'document has no DataIntegrityProof object');
    return {
      schema: 'epcis/signature-verification/1.0',
      verified: false,
      cryptosuite: null,
      verificationMethod: null,
      proofPurpose: null,
      created: null,
      errors,
      limits: [...SIGNING_LIMITS],
    };
  }

  if (proof.type !== 'DataIntegrityProof') {
    fail('UNSUPPORTED_PROOF_TYPE', 'expected proof.type DataIntegrityProof');
  }
  if (proof.cryptosuite !== 'eddsa-jcs-2022') {
    fail('UNSUPPORTED_CRYPTOSUITE', 'expected proof.cryptosuite eddsa-jcs-2022');
  }
  if (typeof proof.verificationMethod !== 'string' || !proof.verificationMethod || !URL.canParse(proof.verificationMethod)) {
    fail('INVALID_VERIFICATION_METHOD', 'proof.verificationMethod must be an absolute URI');
  } else {
    try { uri(proof.verificationMethod, 'verificationMethod'); }
    catch { fail('INVALID_VERIFICATION_METHOD', 'proof.verificationMethod must be an absolute URI'); }
  }
  if (typeof proof.proofPurpose !== 'string' || !proof.proofPurpose || /\s/.test(proof.proofPurpose)) {
    fail('INVALID_PROOF_PURPOSE', 'proof.proofPurpose must be a non-empty token');
  }
  if (options.expectedProofPurpose !== undefined && proof.proofPurpose !== options.expectedProofPurpose) {
    fail('PURPOSE_MISMATCH', `expected proofPurpose ${options.expectedProofPurpose}`);
  }
  if (options.expectedVerificationMethod !== undefined && proof.verificationMethod !== options.expectedVerificationMethod) {
    fail('VERIFICATION_METHOD_MISMATCH', `expected verificationMethod ${options.expectedVerificationMethod}`);
  }
  if (proof.created !== undefined) {
    try { instant(proof.created, 'proof.created'); }
    catch { fail('INVALID_CREATED', 'proof.created must be a valid ISO-8601 timestamp'); }
  }

  // Enforce @context alignment between unsecured document and proof configuration.
  if (unsecured['@context'] !== undefined) {
    if (proof['@context'] === undefined) {
      fail('CONTEXT_MISMATCH', 'proof.@context is required when the signed document declares @context');
    } else {
      try {
        if (jcsCanonicalize(proof['@context']) !== jcsCanonicalize(unsecured['@context'])) {
          fail('CONTEXT_MISMATCH', 'proof.@context differs from document.@context');
        }
      } catch {
        fail('CONTEXT_MISMATCH', 'invalid @context structure');
      }
    }
  } else if (proof['@context'] !== undefined) {
    fail('CONTEXT_MISMATCH', 'proof.@context must not be present when document has no @context');
  }

  let signatureBytes = null;
  if (typeof proof.proofValue !== 'string' || !proof.proofValue) {
    fail('MISSING_PROOF_VALUE', 'proof.proofValue is required');
  } else {
    try {
      signatureBytes = decodeMultibaseBase58btc(proof.proofValue);
      if (signatureBytes.length !== ED25519_SIG_BYTES) {
        fail('INVALID_PROOF_VALUE', `expected a ${ED25519_SIG_BYTES}-byte Ed25519 signature`);
        signatureBytes = null;
      }
    } catch (e) {
      fail('INVALID_PROOF_VALUE', e.reason || e.message);
    }
  }

  let verified = false;
  if (errors.length === 0 && signatureBytes) {
    try {
      const { proofValue, ...proofConfig } = proof;
      void proofValue;
      const hashData = Buffer.concat([jcsSha256(proofConfig), jcsSha256(unsecured)]);
      verified = crypto.verify(null, hashData, pubKey, signatureBytes);
      if (!verified) fail('INVALID_SIGNATURE', 'Ed25519 signature does not match the canonicalized proof and document');
    } catch (e) {
      fail('CANONICALIZATION_ERROR', e.reason || e.message);
    }
  }

  return {
    schema: 'epcis/signature-verification/1.0',
    verified,
    cryptosuite: typeof proof.cryptosuite === 'string' ? proof.cryptosuite : null,
    verificationMethod: typeof proof.verificationMethod === 'string' ? proof.verificationMethod : null,
    proofPurpose: typeof proof.proofPurpose === 'string' ? proof.proofPurpose : null,
    created: typeof proof.created === 'string' ? proof.created : null,
    errors,
    limits: [...SIGNING_LIMITS],
  };
}

module.exports = {
  jcsCanonicalize,
  jcsSha256,
  jcsSha256Hex,
  encodeBase58btc,
  decodeBase58btc,
  encodeMultibaseBase58btc,
  decodeMultibaseBase58btc,
  createEd25519KeyPair,
  loadPrivateKey,
  loadPublicKey,
  readKeyFile,
  signDataIntegrity,
  verifyDataIntegrity,
  SIGNING_LIMITS,
};
