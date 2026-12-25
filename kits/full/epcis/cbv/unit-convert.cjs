'use strict';

// Opt-in exact same-dimension unit conversion and UN/CEFACT Rec 20 deprecated
// unit audit (v0.14.0), backed by kits/full/epcis/cbv/unit-conversions.json
// (digest-verified against pinned QUDT Units and Rec 20 by scripts/verify-unit-table.py).
//
// Design discipline (VOUnits / UCUM / QUDT):
//  - Conversion requires BOTH identical QUDT dimension vector AND at least one
//    shared CBV MeasurementType. Same-dimension but distinct physical quantities
//    (e.g., Energy JOU vs Torque NU, Angle DD vs Percent P1, Frequency HTZ vs
//    Radioactivity BQL) are strictly forbidden.
//  - Affine offset units (CEL, FAH) use QUDT's pre-multiplication offset rule:
//      si = (value + offset) * multiplier
//      target = si / targetMultiplier - targetOffset
//    and are refused when allowAffine is false (mass-balance ratios).
//  - Deprecated (Rec 20 status D, 71 codes) and marked-for-deletion (status X,
//    309 codes) unit codes are surfaced explicitly for audit.

const { check, ProfileError } = require('../profile.cjs');
const { validateDocument } = require('../validate.cjs');
const unitTable = require('./unit-table.json');
const convTable = require('./unit-conversions.json');

const DIMENSIONLESS_VECTOR = 'A0E0L0I0M0H0T0D1';
const DEPRECATED_D = new Set(convTable.deprecatedCodes.D || []);
const DEPRECATED_X = new Set(convTable.deprecatedCodes.X || []);
const UNITS = Object.freeze(Object.assign(Object.create(null), convTable.units));

// Explicit allowlist of additive extensive CBV physical measurements suitable
// for mass/volume/material-balance normalization. Intensive properties
// (Pressure, Density, Speed, Voltage, Frequency, Temperature, Dose, etc.)
// and dimensionless ratios/counts are excluded from mass-balance summing.
// Ordered so Length takes precedence over Altitude for MTR/CMT/MMT/KMT.
const EXTENSIVE_MEASUREMENTS = Object.freeze([
  'Mass', 'Volume', 'AmountOfSubstance', 'Area', 'Length', 'Time', 'Energy', 'ElectricCharge',
]);

const UNIT_CONVERT_LIMITS = Object.freeze([
  'Conversions cover only the 112 reviewed UN/CEFACT Rec 20 codes in unit-conversions.json using pinned QUDT conversionMultiplier and conversionOffset factors.',
  'Same-dimension units that do not share a CBV MeasurementType (for example Energy JOU and Torque NU) are never converted.',
  'Cross-dimension conversions (for example mass KGM to volume LTR or count C62) require material density or pack ratios outside the unit table and fail closed.',
  'Deprecated (D) and marked-for-deletion (X) status reflects the pinned 2022-02-01 Rec 20 snapshot, not a live UN/CEFACT lookup.',
]);

// Parse a decimal string (e.g. "0.001", "273.15", "1000.0") into exact BigInt { num, den }
// for exact rational arithmetic when factors have finite decimal expansions.
function parseExactDecimal(text) {
  const s = String(text).trim();
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = m[4] ? Number(m[4]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 60) return null;
  const digits = BigInt(intPart + fracPart);
  const scale = exp - fracPart.length;
  if (scale >= 0) return { num: sign * digits * (10n ** BigInt(scale)), den: 1n };
  return { num: sign * digits, den: 10n ** BigInt(-scale) };
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) { const t = x % y; x = y; y = t; }
  return x || 1n;
}

function reduceRat(num, den) {
  if (den < 0n) { num = -num; den = -den; }
  const g = gcdBigInt(num, den);
  return { num: num / g, den: den / g };
}

function rationalToDecimalString(rat) {
  // Check if denominator has only factors of 2 and 5 (exact finite decimal).
  let d = rat.den;
  let twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== 1n) return null;
  const places = Math.max(twos, fives);
  let scaled = rat.num * (2n ** BigInt(places - twos)) * (5n ** BigInt(places - fives));
  const neg = scaled < 0n;
  if (neg) scaled = -scaled;
  const digits = scaled.toString();
  if (places === 0) return (neg ? '-' : '') + digits;
  const padded = digits.padStart(places + 1, '0');
  const whole = padded.slice(0, padded.length - places);
  const frac = padded.slice(padded.length - places).replace(/0+$/, '');
  return (neg ? '-' : '') + (frac ? `${whole}.${frac}` : whole);
}

// QUDT represents non-terminating rational multipliers (5/9, 1/3600, 10/36, 1/60000)
// to 34 decimal digits; avoid false exact-decimal claims on repeating/irrational factors.
const NON_TERMINATING_CODES = new Set(['FAH', 'DD', 'KMH', 'E93', 'L2']);

function isFiniteExactCode(code) {
  return Object.hasOwn(UNITS, code) && !NON_TERMINATING_CODES.has(code);
}

function sharedMeasurements(fromCode, toCode) {
  if (typeof fromCode !== 'string' || typeof toCode !== 'string') return [];
  if (!Object.hasOwn(UNITS, fromCode) || !Object.hasOwn(UNITS, toCode)) return [];
  const a = UNITS[fromCode];
  const b = UNITS[toCode];
  if (a.dimension !== b.dimension) return [];
  const setB = new Set(b.measurements);
  return a.measurements.filter(m => setB.has(m));
}

function convertiblePeers(code, { allowAffine = true } = {}) {
  if (typeof code !== 'string' || !Object.hasOwn(UNITS, code)) return [];
  const entry = UNITS[code];
  if (!allowAffine && entry.affine) return [];
  return Object.keys(UNITS)
    .filter(other => other !== code &&
      (!UNITS[other].affine || allowAffine) &&
      sharedMeasurements(code, other).length > 0)
    .sort();
}

function auditUnitCode(code) {
  check(typeof code === 'string' && code.length > 0, 'code', 'expected a non-empty UN/CEFACT unit code', 'InvalidInput');
  if (Object.hasOwn(UNITS, code)) {
    const entry = UNITS[code];
    return {
      code,
      status: 'active-reviewed',
      rec20Status: 'active',
      dimension: entry.dimension,
      multiplier: entry.multiplier,
      offset: entry.offset,
      affine: entry.affine,
      measurements: [...entry.measurements],
      convertibleWith: convertiblePeers(code),
    };
  }
  if (DEPRECATED_D.has(code)) {
    return {
      code,
      status: 'deprecated',
      rec20Status: 'D',
      dimension: null,
      multiplier: null,
      offset: null,
      affine: null,
      measurements: [],
      convertibleWith: [],
    };
  }
  if (DEPRECATED_X.has(code)) {
    return {
      code,
      status: 'marked-for-deletion',
      rec20Status: 'X',
      dimension: null,
      multiplier: null,
      offset: null,
      affine: null,
      measurements: [],
      convertibleWith: [],
    };
  }
  return {
    code,
    status: 'unreviewed',
    rec20Status: null,
    dimension: null,
    multiplier: null,
    offset: null,
    affine: null,
    measurements: [],
    convertibleWith: [],
  };
}

function canConvert(fromCode, toCode, options = {}) {
  const allowAffine = options.allowAffine !== false;
  if (typeof fromCode !== 'string' || typeof toCode !== 'string') return false;
  if (!Object.hasOwn(UNITS, fromCode) || !Object.hasOwn(UNITS, toCode)) return false;
  const from = UNITS[fromCode];
  const to = UNITS[toCode];
  if (from.dimension !== to.dimension) return false;
  if (!allowAffine && (from.affine || to.affine)) return false;
  const shared = sharedMeasurements(fromCode, toCode);
  if (!shared.length) return false;
  if (options.measurement !== undefined) {
    return shared.includes(options.measurement);
  }
  return true;
}

function convertUnit(value, fromCode, toCode, options = {}) {
  check(typeof value === 'number' && Number.isFinite(value), 'value', 'expected a finite numeric value', 'InvalidInput');
  check(typeof fromCode === 'string' && fromCode.length > 0, 'from', 'expected a unit code', 'InvalidInput');
  check(typeof toCode === 'string' && toCode.length > 0, 'to', 'expected a unit code', 'InvalidInput');
  const allowAffine = options.allowAffine !== false;

  for (const [field, code] of [['from', fromCode], ['to', toCode]]) {
    if (!Object.hasOwn(UNITS, code)) {
      if (DEPRECATED_D.has(code)) {
        throw new ProfileError(field, `unit code ${code} is deprecated in UN/CEFACT Rec 20 (status D)`, 'DEPRECATED_UNIT');
      }
      if (DEPRECATED_X.has(code)) {
        throw new ProfileError(field, `unit code ${code} is marked for deletion in UN/CEFACT Rec 20 (status X)`, 'DEPRECATED_UNIT');
      }
      throw new ProfileError(field, `unit code ${code} is outside the 112 reviewed conversion table entries`, 'UNKNOWN_UNIT');
    }
  }

  const from = UNITS[fromCode];
  const to = UNITS[toCode];
  if (from.dimension !== to.dimension) {
    throw new ProfileError('to',
      `cannot convert across physical dimensions: ${fromCode} (${from.dimension}) -> ${toCode} (${to.dimension})`,
      'INCOMPATIBLE_DIMENSION');
  }
  const shared = sharedMeasurements(fromCode, toCode);
  if (!shared.length) {
    throw new ProfileError('to',
      `units ${fromCode} and ${toCode} share dimension ${from.dimension} but have no common CBV MeasurementType`,
      'INCOMPATIBLE_MEASUREMENT');
  }
  if (options.measurement !== undefined && !shared.includes(options.measurement)) {
    throw new ProfileError('measurement',
      `units ${fromCode} and ${toCode} are not both reviewed under measurement ${options.measurement}`,
      'INCOMPATIBLE_MEASUREMENT');
  }
  if (!allowAffine && (from.affine || to.affine)) {
    throw new ProfileError('from',
      `affine offset units (${fromCode} -> ${toCode}) are not valid for ratio or mass-balance scaling`,
      'AFFINE_RATIO_DISALLOWED');
  }

  const mFrom = Number(from.multiplier);
  const bFrom = Number(from.offset);
  const mTo = Number(to.multiplier);
  const bTo = Number(to.offset);

  let siValue;
  let converted;
  let exactDecimal = null;

  if (fromCode === toCode) {
    siValue = (value + bFrom) * mFrom;
    converted = value;
    exactDecimal = String(Object.is(value, -0) ? 0 : value);
  } else if (isFiniteExactCode(fromCode) && isFiniteExactCode(toCode)) {
    const vRat = parseExactDecimal(String(value));
    const mfRat = parseExactDecimal(from.multiplier);
    const bfRat = parseExactDecimal(from.offset);
    const mtRat = parseExactDecimal(to.multiplier);
    const btRat = parseExactDecimal(to.offset);
    if (vRat && mfRat && bfRat && mtRat && btRat) {
      // si = (v + bf) * mf
      const sumFrom = reduceRat(vRat.num * bfRat.den + bfRat.num * vRat.den, vRat.den * bfRat.den);
      const siRat = reduceRat(sumFrom.num * mfRat.num, sumFrom.den * mfRat.den);
      // out = si / mt - bt
      const divTo = reduceRat(siRat.num * mtRat.den, siRat.den * mtRat.num);
      const outRat = reduceRat(divTo.num * btRat.den - btRat.num * divTo.den, divTo.den * btRat.den);
      const siStr = rationalToDecimalString(siRat);
      const outStr = rationalToDecimalString(outRat);
      siValue = siStr !== null ? Number(siStr) : Number(siRat.num) / Number(siRat.den);
      converted = outStr !== null ? Number(outStr) : Number(outRat.num) / Number(outRat.den);
      exactDecimal = outStr;
    } else {
      siValue = (value + bFrom) * mFrom;
      converted = siValue / mTo - bTo;
    }
  } else {
    // Use exact 5/9 rational for Fahrenheit so 32 F -> 0 C and 212 F -> 100 C have zero ulp drift.
    const exactMult = code => {
      if (code === 'FAH') return { num: 5n, den: 9n };
      if (code === 'KMH') return { num: 5n, den: 18n };
      if (code === 'E93') return { num: 1n, den: 3600n };
      if (code === 'L2') return { num: 1n, den: 60000n };
      return parseExactDecimal(UNITS[code].multiplier);
    };
    if (fromCode !== 'DD' && toCode !== 'DD') {
      const vRat = parseExactDecimal(String(value));
      const mfRat = exactMult(fromCode);
      const bfRat = parseExactDecimal(from.offset);
      const mtRat = exactMult(toCode);
      const btRat = parseExactDecimal(to.offset);
      if (vRat && mfRat && bfRat && mtRat && btRat) {
        const sumFrom = reduceRat(vRat.num * bfRat.den + bfRat.num * vRat.den, vRat.den * bfRat.den);
        const siRat = reduceRat(sumFrom.num * mfRat.num, sumFrom.den * mfRat.den);
        const divTo = reduceRat(siRat.num * mtRat.den, siRat.den * mtRat.num);
        const outRat = reduceRat(divTo.num * btRat.den - btRat.num * divTo.den, divTo.den * btRat.den);
        const siStr = rationalToDecimalString(siRat);
        const outStr = rationalToDecimalString(outRat);
        siValue = siStr !== null ? Number(siStr) : Number(siRat.num) / Number(siRat.den);
        converted = outStr !== null ? Number(outStr) : Number(outRat.num) / Number(outRat.den);
        exactDecimal = outStr;
      } else {
        siValue = (value + bFrom) * mFrom;
        converted = siValue / mTo - bTo;
      }
    } else {
      siValue = (value + bFrom) * mFrom;
      converted = siValue / mTo - bTo;
    }
  }

  if (Object.is(converted, -0)) converted = 0;
  if (Object.is(siValue, -0)) siValue = 0;

  return {
    schema: 'epcis/unit-conversion/1.0',
    from: fromCode,
    to: toCode,
    inputValue: value,
    value: converted,
    siValue,
    ...(exactDecimal !== null ? { exactDecimal } : {}),
    dimension: from.dimension,
    sharedMeasurements: shared,
    affine: from.affine || to.affine,
    limits: [...UNIT_CONVERT_LIMITS],
  };
}

// Find the coherent SI base code for an additive extensive (non-intensive,
// non-dimensionless, non-affine) physical measurement shared by a set of
// reviewed unit codes. Returns null if codes cannot safely be normalized
// together for mass/material-balance accounting.
function extensiveGroupForCodes(codes) {
  const unique = [...new Set(codes)].filter(c => typeof c === 'string' && c.length > 0);
  if (!unique.length) return null;
  for (const code of unique) {
    if (!Object.hasOwn(UNITS, code)) return null;
    const entry = UNITS[code];
    if (entry.affine || entry.dimension === DIMENSIONLESS_VECTOR) return null;
  }
  const dim = UNITS[unique[0]].dimension;
  if (unique.some(c => UNITS[c].dimension !== dim)) return null;
  let shared = [...UNITS[unique[0]].measurements];
  for (let i = 1; i < unique.length; i++) {
    const s = new Set(UNITS[unique[i]].measurements);
    shared = shared.filter(m => s.has(m));
  }
  const extensiveShared = EXTENSIVE_MEASUREMENTS.filter(m => shared.includes(m));
  if (!extensiveShared.length) return null;
  const measurement = extensiveShared[0];
  const row = unitTable.measurements[measurement];
  const siCode = (row?.codes || []).find(c => Object.hasOwn(UNITS, c) && UNITS[c].multiplier === '1.0' && !UNITS[c].affine) || unique[0];
  return { measurement, dimension: dim, siCode };
}

function summarizeAudits(items) {
  const summary = { activeReviewed: 0, deprecated: 0, markedForDeletion: 0, unreviewed: 0 };
  for (const info of items) {
    if (info.status === 'active-reviewed') summary.activeReviewed++;
    else if (info.status === 'deprecated') summary.deprecated++;
    else if (info.status === 'marked-for-deletion') summary.markedForDeletion++;
    else summary.unreviewed++;
  }
  return summary;
}

function auditUnitCodes(codes) {
  check(Array.isArray(codes) && codes.length > 0, 'code', 'supply at least one unit code', 'InvalidInput');
  const results = codes.map(auditUnitCode);
  const summary = summarizeAudits(results);
  const hasDeprecated = summary.deprecated > 0 || summary.markedForDeletion > 0;
  return {
    schema: 'epcis/unit-audit/1.0',
    mode: 'codes',
    ok: !hasDeprecated,
    reviewRequired: hasDeprecated || summary.unreviewed > 0,
    total: results.length,
    summary,
    codes: results,
    limits: [...UNIT_CONVERT_LIMITS],
  };
}

function auditDocumentUnits(documents) {
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one EPCIS document', 'InvalidInput');
  const occurrences = [];
  const add = (code, eventID, field) => {
    occurrences.push({ eventID, field, ...auditUnitCode(code) });
  };
  for (const doc of documents) {
    const events = validateDocument(doc, true);
    for (const ev of events) {
      for (const listName of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
        (ev[listName] || []).forEach((q, idx) => {
          if (typeof q.uom === 'string' && q.uom) add(q.uom, ev.eventID, `${listName}[${idx}].uom`);
        });
      }
      (ev.sensorElementList || []).forEach((el, ei) => {
        (el.sensorReport || []).forEach((rep, ri) => {
          if (typeof rep.uom === 'string' && rep.uom) add(rep.uom, ev.eventID, `sensorElementList[${ei}].sensorReport[${ri}].uom`);
        });
      });
    }
  }
  const summary = summarizeAudits(occurrences);
  const hasDeprecated = summary.deprecated > 0 || summary.markedForDeletion > 0;
  return {
    schema: 'epcis/unit-audit/1.0',
    mode: 'documents',
    ok: !hasDeprecated,
    reviewRequired: hasDeprecated || summary.unreviewed > 0,
    total: occurrences.length,
    summary,
    occurrences,
    limits: [...UNIT_CONVERT_LIMITS],
  };
}

module.exports = {
  auditUnitCode,
  auditUnitCodes,
  auditDocumentUnits,
  sharedMeasurements,
  convertiblePeers,
  canConvert,
  convertUnit,
  extensiveGroupForCodes,
  EXTENSIVE_MEASUREMENTS,
  DIMENSIONLESS_VECTOR,
  UNIT_CONVERT_LIMITS,
};
