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
// 64 bytes need at most 88 base58 characters. Decoding takes quadratic time,
// so lengths are checked before anything is decoded.
const MAX_SIGNATURE_CHARS = 1 + 88;
const MAX_BASE58_CHARS = 256;
// An issuer's clock may run a little ahead of the verifier's.
const CLOCK_SKEW_SECONDS = 300;
const ED25519_MULTICODEC = Buffer.from([0xed, 0x01]);

const SIGNING_LIMITS = Object.freeze([
  'Cryptographic verification checks the Ed25519 signature against the caller-supplied public key offline; it does not resolve DID documents, so whose key it is rests on what the caller stated.',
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
  check(text.length <= MAX_BASE58_CHARS, 'base58btc',
    `${text.length} characters, at most ${MAX_BASE58_CHARS} are decoded`, 'TooLarge');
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
      check(input.length <= MAX_KEY_BYTES, fieldName, 'a key is at most 64 KiB', 'TooLarge');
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

// Like instant(), for times that somebody else wrote: XML Schema allows any
// number of fraction digits, and .NET writes seven. Six are compared, and the
// text itself is what gets signed.
function moment(value, field) {
  try { return instant(typeof value === 'string' ? value.replace(/^(.{19}\.\d{6})\d+/, '$1') : value, field); }
  catch { throw new ProfileError(field, 'expected a real date and time with an explicit offset', 'InvalidInput'); }
}

function signDataIntegrity(document, options = {}) {
  check(isPlainObject(document), 'document', 'expected a plain JSON object to sign' +
    (Array.isArray(document) ? ', because the signature is a field of it. Put the list into a field, for example {"items": [...]}' : ''), 'InvalidInput');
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
  moment(created, 'created');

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

const SUPPORTED_PROOF = 'DataIntegrityProof/eddsa-jcs-2022';
// Nothing is known to be wrong, but there is no basis for a verdict: a kind of
// signature this tool cannot check, or a log root without a trust anchor.
const UNCHECKABLE = ['UNSUPPORTED_PROOF_TYPE', 'UNSUPPORTED_CRYPTOSUITE', 'UNSUPPORTED_PROOF_SET',
  'UNSUPPORTED_PROOF_CHAIN', 'PROOF_NOT_SUPPORTED', 'UNANCHORED_ROOT'];

function proofKind(proof) {
  if (!isPlainObject(proof)) return 'not an object';
  const label = value => (typeof value === 'string' ? value.slice(0, 60) : 'unnamed');
  return label(proof.type) + (proof.cryptosuite === undefined ? '' : '/' + label(proof.cryptosuite));
}

// Data Integrity allows a list of proofs. One supported proof in the list is
// enough; a list is never reported as a missing signature.
function selectProof(given) {
  if (given === undefined) return { error: ['MISSING_PROOF', 'the document carries no proof'] };
  if (!Array.isArray(given)) {
    return isPlainObject(given) ? { proof: given, others: [] }
      : { error: ['INVALID_PROOF', 'proof must be an object or a list of objects'] };
  }
  if (!given.length) return { error: ['MISSING_PROOF', 'the document carries an empty list of proofs'] };
  const kinds = given.map(proofKind);
  const usable = given.filter((_, i) => kinds[i] === SUPPORTED_PROOF);
  if (usable.length === 1) return { proof: usable[0], others: kinds.filter(k => k !== SUPPORTED_PROOF) };
  return { error: ['UNSUPPORTED_PROOF_SET', `the document carries ${given.length} proof(s) of these kinds: ` +
    kinds.slice(0, 5).join(', ') + (kinds.length > 5 ? ', ...' : '') +
    `; this tool checks a document with exactly one ${SUPPORTED_PROOF} proof`] };
}

// The did:key spelling of a public key: multicodec prefix 0xed01, base58btc.
function multikeyOf(publicKey) {
  return encodeMultibaseBase58btc(Buffer.concat([ED25519_MULTICODEC,
    Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')]));
}

// Checks the signature and what the proof says about itself, not the time and
// not the signer. assessTrust adds those.
function verifyDataIntegrity(signedDocument, options = {}) {
  const pubKey = loadPublicKey(options.publicKey ?? options.verifyKey);
  const errors = [];
  const fail = (code, detail) => errors.push({ code, detail });
  const text = value => (typeof value === 'string' ? value : null);
  const done = (proof, verified, more = {}) => ({
    schema: 'epcis/signature-verification/1.1',
    verified,
    signature: verified ? 'verified'
      : errors.some(e => e.code === 'MISSING_PROOF') ? 'absent'
      : errors.every(e => UNCHECKABLE.includes(e.code)) ? 'not-checked' : 'invalid',
    cryptosuite: text(proof?.cryptosuite),
    verificationMethod: text(proof?.verificationMethod),
    proofPurpose: text(proof?.proofPurpose),
    created: text(proof?.created),
    expires: text(proof?.expires),
    ...more,
    errors,
    limits: [...SIGNING_LIMITS],
  });

  if (!isPlainObject(signedDocument)) {
    fail('INVALID_DOCUMENT', 'expected a plain JSON object');
    return done(null, false);
  }
  const { proof: given, ...unsecured } = signedDocument;
  const { proof, others, error } = selectProof(given);
  if (error) {
    fail(...error);
    return done(null, false);
  }
  if (proof.type !== 'DataIntegrityProof') {
    fail('UNSUPPORTED_PROOF_TYPE', `the proof is ${proofKind(proof)}; this tool checks ${SUPPORTED_PROOF}`);
    return done(proof, false);
  }
  if (proof.cryptosuite !== 'eddsa-jcs-2022') {
    fail('UNSUPPORTED_CRYPTOSUITE', `the proof is ${proofKind(proof)}; this tool checks ${SUPPORTED_PROOF}`);
    return done(proof, false);
  }
  if (proof.previousProof !== undefined) {
    fail('UNSUPPORTED_PROOF_CHAIN', 'the proof depends on an earlier proof; this tool does not check proof chains');
    return done(proof, false);
  }

  if (typeof proof.verificationMethod !== 'string' || !proof.verificationMethod || !URL.canParse(proof.verificationMethod)) {
    fail('INVALID_VERIFICATION_METHOD', 'proof.verificationMethod must be an absolute URI');
  } else {
    try { uri(proof.verificationMethod, 'verificationMethod'); }
    catch { fail('INVALID_VERIFICATION_METHOD', 'proof.verificationMethod must be an absolute URI'); }
    // A did:key names the key itself, so it can be compared without a lookup.
    if (proof.verificationMethod.startsWith('did:key:')) {
      const key = multikeyOf(pubKey);
      if (!['did:key:' + key, 'did:key:' + key + '#' + key].includes(proof.verificationMethod)) {
        fail('VERIFICATION_METHOD_KEY_MISMATCH', 'proof.verificationMethod names another key than the one supplied');
      }
    }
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
  for (const key of ['created', 'expires']) {
    if (proof[key] === undefined) continue;
    try { moment(proof[key], 'proof.' + key); }
    catch { fail('INVALID_' + key.toUpperCase(), `proof.${key} must be a valid ISO-8601 timestamp`); }
  }

  // W3C vc-di-eddsa 3.3.2: the document's contexts have to start with those of
  // the proof, and the signature covers only the contexts in the proof. A
  // context added later does not break it, but nobody signed that context.
  let signedPart = unsecured, unsignedContexts = 0;
  if (proof['@context'] !== undefined) {
    const inProof = [].concat(proof['@context']), inDocument = [].concat(unsecured['@context'] ?? []);
    let starts = false;
    try { starts = inProof.every((c, i) => i < inDocument.length && jcsCanonicalize(c) === jcsCanonicalize(inDocument[i])); }
    catch { /* a context that cannot be written canonically matches nothing */ }
    if (!starts) fail('CONTEXT_MISMATCH', 'document.@context does not start with proof.@context');
    unsignedContexts = Math.max(0, inDocument.length - inProof.length);
    signedPart = { ...unsecured, '@context': proof['@context'] };
  }

  let signatureBytes = null;
  if (typeof proof.proofValue !== 'string' || !proof.proofValue) {
    fail('MISSING_PROOF_VALUE', 'proof.proofValue is required');
  } else if (proof.proofValue.length > MAX_SIGNATURE_CHARS) {
    fail('INVALID_PROOF_VALUE', `${proof.proofValue.length} characters, an Ed25519 signature has at most ${MAX_SIGNATURE_CHARS}`);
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
      const hashData = Buffer.concat([jcsSha256(proofConfig), jcsSha256(signedPart)]);
      verified = crypto.verify(null, hashData, pubKey, signatureBytes);
      if (!verified) {
        fail('INVALID_SIGNATURE', 'Ed25519 signature does not match the canonicalized proof and document');
        if (unsecured['@context'] !== undefined && proof['@context'] === undefined) {
          fail('CONTEXT_MISMATCH', 'the document declares @context and the proof does not; it may have been removed after signing');
        }
      }
    } catch (e) {
      fail('CANONICALIZATION_ERROR', e.reason || e.message);
    }
  }
  return done(proof, verified, {
    ...(unsignedContexts ? { unsignedContexts } : {}),
    ...(others.length ? { otherProofs: others.slice(0, 5) } : {}),
  });
}

// ---------------------------------------------------------------------------
// 5. What a signature may be taken to mean
// ---------------------------------------------------------------------------

// The party that a key address belongs to: the DID, or the URL without its
// fragment.
const partyOf = id => id.split(id.startsWith('did:') ? /[/?#]/ : '#', 1)[0];

const entry = (reason, detail, more = {}) => ({ reason, detail, ...more });

// What a credential can say at its top level and this tool reads or prints.
// name, description and budget make no claim that could change a verdict.
const READ_MEMBERS = ['@context', 'type', 'id', 'issuer', 'name', 'description', 'validFrom', 'validUntil',
  'issuanceDate', 'expirationDate', 'credentialSubject', 'credentialStatus', 'proof', 'budget'];
const READ_PROOF = ['@context', 'id', 'type', 'cryptosuite', 'created', 'expires', 'verificationMethod', 'proofPurpose', 'proofValue'];

// Members that somebody signed and nobody here looked at. Other signed files
// can hold anything, so only what claims to be a credential is listed.
function notEvaluated(source, proof) {
  const types = [].concat(source.type);
  const credential = types.includes('VerifiableCredential') || types.includes('VerifiablePresentation') || source.credentialSubject !== undefined;
  return [...(credential ? Object.keys(source).filter(k => !READ_MEMBERS.includes(k)) : []),
    ...Object.keys(proof ?? {}).filter(k => !READ_PROOF.includes(k)).map(k => 'proof.' + k)];
}

function statusOf(item) {
  const text = value => (typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 300) : null);
  if (typeof item === 'string') return { type: null, purpose: null, address: text(item), index: null };
  return { type: text(item?.type), purpose: text(item?.statusPurpose), address: text(item?.statusListCredential ?? item?.id), index: text(item?.statusListIndex) };
}

// undefined when no issuer is stated, null when it cannot be read.
function issuerOf(document) {
  const { issuer } = document;
  if (issuer === undefined || typeof issuer === 'string') return issuer;
  return typeof issuer?.id === 'string' ? issuer.id : null;
}

/**
 * Four separate answers about a file that may be signed.
 *
 * signature  verified | invalid | not-checked | absent
 * validity   { status: current | expired | not-yet-valid | not-stated | not-understood, ... }
 * signer     matches-issuer | differs-from-issuer | not-stated-by-caller, and
 *            matches-key-owner | differs-from-key-owner for a file that names
 *            no issuer; not-established while the signature does not hold
 * authenticated  true only when the signature holds, the period covers the
 *            time of the check, and the caller has said whose key it is and
 *            that party is the one that signed. Never while the file carries
 *            contexts that nobody signed, or names a status list that the
 *            caller has not looked at
 *
 * options: verifyKey, keyOwner, at, expectedProofPurpose,
 * expectedVerificationMethod, statusChecked (the caller has looked up
 * credentialStatus). errors are negative verdicts, alerts need a person,
 * notices are ordinary facts.
 */
function assessTrust(document, options = {}) {
  const source = isPlainObject(document) ? document : {};
  const withKey = options.publicKey !== undefined || options.verifyKey !== undefined;
  const { keyOwner } = options;
  check(withKey || keyOwner === undefined, 'keyOwner',
    'the owner of a key can only be stated together with the key (--verify-key)', 'InvalidInput');
  if (keyOwner !== undefined) checkAbsoluteUri(keyOwner, 'keyOwner');
  const checkedAt = options.at === undefined ? new Date().toISOString() : options.at;
  const now = moment(checkedAt, 'at');
  const errors = [], alerts = [], notices = [];
  const fail = (code, detail) => errors.push({ code, detail });

  const proofCheck = withKey ? verifyDataIntegrity(document, options) : null;
  const picked = selectProof(source.proof);
  if (proofCheck) errors.push(...proofCheck.errors);
  else if (picked.error?.[0] === 'INVALID_PROOF') fail(...picked.error);
  const signature = proofCheck ? proofCheck.signature
    : picked.error?.[0] === 'MISSING_PROOF' ? 'absent'
    : picked.error?.[0] === 'INVALID_PROOF' ? 'invalid' : 'not-checked';
  const verified = signature === 'verified';

  // Time. issuanceDate and expirationDate are the names of VC data model 1.1.
  // A file that states both an old and a new name has to satisfy both.
  const stated = { validFrom: source.validFrom, issuanceDate: source.issuanceDate, validUntil: source.validUntil,
    expirationDate: source.expirationDate, proofExpires: picked.proof?.expires };
  const read = value => { try { return moment(value); } catch { return null; } };
  const times = Object.fromEntries(Object.entries(stated).filter(([, v]) => v !== undefined).map(([k, v]) => [k, read(v)]));
  const known = value => typeof value === 'bigint';
  const early = ['validFrom', 'issuanceDate'].find(k => known(times[k]) && now < times[k]);
  const late = ['validUntil', 'expirationDate'].find(k => known(times[k]) && now >= times[k]);
  const proofLate = known(times.proofExpires) && now >= times.proofExpires;
  if (early) fail('NOT_YET_VALID', `valid from ${stated[early]}, checked at ${checkedAt}`);
  if (late) fail('EXPIRED', `valid until ${stated[late]}, checked at ${checkedAt}`);
  if (proofLate) fail('PROOF_EXPIRED', `the proof expired at ${stated.proofExpires}, checked at ${checkedAt}`);
  const created = picked.proof?.created === undefined ? null : read(picked.proof.created);
  if (known(created) && created > now + BigInt(CLOCK_SKEW_SECONDS) * 1000000n) {
    fail('PROOF_FROM_FUTURE', `the proof was created at ${picked.proof.created}, more than ${CLOCK_SKEW_SECONDS} seconds after the time of the check ${checkedAt}`);
  }
  const unread = Object.keys(times).filter(k => !known(times[k]));
  const status = late || proofLate ? 'expired' : early ? 'not-yet-valid'
    : unread.length ? 'not-understood' : Object.keys(times).length ? 'current' : 'not-stated';
  if (unread.length) alerts.push(entry('VALIDITY_NOT_UNDERSTOOD', 'these times cannot be read: ' + unread.join(', ')));
  const shown = value => (typeof value === 'string' ? value : null);
  const validity = { status, validFrom: shown(stated[early] ?? stated.validFrom ?? stated.issuanceDate), validUntil: shown(stated[late] ?? stated.validUntil ?? stated.expirationDate),
    ...('proofExpires' in times ? { proofExpires: shown(stated.proofExpires) } : {}), checkedAt };

  // Signer. A key address is only a claim, and the address and the issuer both
  // come from the sender, so they prove nothing without the caller's word on
  // whose key it is.
  let signer = 'not-stated-by-caller';
  if (keyOwner !== undefined) {
    const issuer = issuerOf(source), role = issuer === undefined ? 'key-owner' : 'issuer';
    const method = proofCheck.verificationMethod;
    const belongs = method !== null && (partyOf(method) === partyOf(keyOwner) ||
      // verifyDataIntegrity has already compared a did:key with the key.
      (method.startsWith('did:key:') && !keyOwner.startsWith('did:key:')));
    if (issuer !== undefined && issuer !== keyOwner) {
      signer = 'differs-from-issuer';
      fail('SIGNER_NOT_ISSUER', `the key belongs to ${keyOwner}, the issuer is ${issuer === null ? 'not readable' : issuer}`);
    } else if (method !== null && !belongs) {
      signer = 'differs-from-' + role;
      fail('SIGNER_NOT_ISSUER', `the proof names a key of ${partyOf(method)}, not of ${keyOwner}`);
    } else signer = verified ? 'matches-' + role : 'not-established';
  }

  // The issuer withdraws a credential through this member and nowhere else.
  const statuses = [].concat(source.credentialStatus ?? []).filter(x => x !== null);
  const statusOpen = statuses.length > 0 && options.statusChecked !== true;
  if (statusOpen) {
    alerts.push(entry('CREDENTIAL_STATUS_NOT_CHECKED', 'the issuer can revoke or suspend this credential at the address below, and this tool looks nothing up; look there, then say so with --status-checked',
      { count: statuses.length, statuses: statuses.slice(0, 3).map(statusOf) }));
  } else if (statuses.length) {
    notices.push(entry('CREDENTIAL_STATUS_STATED_BY_CALLER', 'the caller has said that the status of this credential was looked up', { count: statuses.length }));
  }
  const unevaluated = notEvaluated(source, picked.proof);
  if (unevaluated.length) {
    notices.push(entry('FIELDS_NOT_EVALUATED', 'the file also holds these fields; this tool did not read what they say',
      { count: unevaluated.length, fields: unevaluated.slice(0, 10).map(k => k.slice(0, 60)) }));
  }

  if (!withKey && signature === 'not-checked') {
    alerts.push(entry('SIGNATURE_NOT_CHECKED', 'a signature is present and was not checked; check it with --verify-key'));
  }
  const oddPurpose = verified && options.expectedProofPurpose === undefined && proofCheck.proofPurpose !== 'assertionMethod';
  if (verified) {
    if (keyOwner === undefined) {
      alerts.push(entry('KEY_OWNER_NOT_STATED', 'the signature matches the supplied key, but nobody has said whose key it is; state it with --key-owner <issuer id>'));
    }
    if (oddPurpose) {
      alerts.push(entry('UNEXPECTED_PROOF_PURPOSE', `the proof was made for ${proofCheck.proofPurpose}, not for assertionMethod; accept it with --proof-purpose`));
    }
    if (proofCheck.unsignedContexts) {
      alerts.push(entry('CONTEXT_ADDED_AFTER_SIGNING', 'contexts at the end of @context are not covered by the signature: somebody added them, and they can change what the fields mean', { count: proofCheck.unsignedContexts }));
    }
    if (proofCheck.otherProofs) {
      notices.push(entry('OTHER_PROOFS_NOT_CHECKED', 'the file also carries: ' + proofCheck.otherProofs.join(', ')));
    }
    if (status === 'not-stated') notices.push(entry('VALIDITY_NOT_STATED', 'the file states no period of validity, so its age was not judged'));
    if (signer === 'matches-key-owner') notices.push(entry('NO_ISSUER_STATED', 'the file names no issuer; authenticated means that the stated key owner signed it'));
  }
  const authenticated = verified && errors.length === 0 && !oddPurpose && !proofCheck.unsignedContexts && !statusOpen &&
    ['current', 'not-stated'].includes(status) && signer.startsWith('matches-');
  return { signature, validity, signer, keyOwner: keyOwner ?? null, authenticated,
    errors, alerts, notices, verification: proofCheck };
}

// Every error is a reason to look, so reviewRequired is alerts.length > 0.
// Repeated entries become one with a count and a few places.
function alertsFrom(errors, alerts = []) {
  const merged = new Map();
  for (const { code, detail, message, path } of errors) {
    const text = detail ?? message, key = code + '\n' + text;
    const hit = merged.get(key);
    if (hit) {
      hit.count = (hit.count || 1) + 1;
      if (path && !hit.examples?.includes(path) && (hit.examples?.length ?? 0) < 3) hit.examples = [...(hit.examples || []), path];
    } else merged.set(key, { reason: code, detail: text, ...(path ? { examples: [path] } : {}) });
  }
  return [...merged.values(), ...alerts];
}

// The verdict on one signed file, for contracts verifyArtifact.
function verifyArtifact(document, options = {}) {
  loadPublicKey(options.publicKey ?? options.verifyKey);
  const { verification, errors, ...trust } = assessTrust(document, options);
  const { schema, verified, signature, errors: own, limits, ...proof } = verification;
  void schema; void signature; void own;
  const alerts = alertsFrom(errors, trust.alerts);
  return { schema: 'epcis/signature-verification/2.0', valid: errors.length === 0, verified,
    ...trust, reviewRequired: alerts.length > 0, ...proof, errors, alerts, limits };
}

// 0 done, 2 a negative verdict, 3 too little could be checked for a verdict.
// requireAuthenticated accepts nothing short of authenticated.
function trustExitCode(report, requireAuthenticated = false) {
  if (requireAuthenticated && report.authenticated !== true) return 2;
  if (report.valid) return 0;
  return report.errors.every(e => UNCHECKABLE.includes(e.code)) ? 3 : 2;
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
  assessTrust,
  alertsFrom,
  verifyArtifact,
  trustExitCode,
  multikeyOf,
  moment,
  entry,
  SIGNING_LIMITS,
};
