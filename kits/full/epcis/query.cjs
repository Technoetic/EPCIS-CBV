'use strict';

const { TYPES, check, object, list, instant, byTime, uri, term } = require('./profile.cjs');

const fields = {
  eventType: e => [e.type],
  EQ_action: e => [e.action],
  EQ_bizStep: e => [e.bizStep],
  EQ_disposition: e => [e.disposition],
  EQ_persistentDisposition_set: e => e.persistentDisposition?.set,
  EQ_persistentDisposition_unset: e => e.persistentDisposition?.unset,
  EQ_readPoint: e => [e.readPoint?.id],
  EQ_bizLocation: e => [e.bizLocation?.id],
  EQ_eventID: e => [e.eventID],
  EQ_transformationID: e => [e.transformationID],
  EQ_errorReason: e => [e.errorDeclaration?.reason],
  EQ_correctiveEventID: e => e.errorDeclaration?.correctiveEventIDs,
  MATCH_epc: e => e.epcList || e.childEPCs,
  MATCH_parentID: e => [e.parentID],
  MATCH_inputEPC: e => e.inputEPCList,
  MATCH_outputEPC: e => e.outputEPCList,
  MATCH_epcClass: e => (e.quantityList || e.childQuantityList)?.map(x => x.epcClass),
  MATCH_inputEPCClass: e => e.inputQuantityList?.map(x => x.epcClass),
  MATCH_outputEPCClass: e => e.outputQuantityList?.map(x => x.epcClass),
};
fields.MATCH_anyEPC = e => [e.parentID, ...fields.MATCH_epc(e) || [], ...e.inputEPCList || [], ...e.outputEPCList || []];
fields.MATCH_anyEPCClass = e => [...fields.MATCH_epcClass(e) || [],
  ...fields.MATCH_inputEPCClass(e) || [], ...fields.MATCH_outputEPCClass(e) || []];

const cbv = { EQ_bizStep: 'BizStep', EQ_disposition: 'Disp', EQ_persistentDisposition_set: 'Disp',
  EQ_persistentDisposition_unset: 'Disp', EQ_errorReason: 'ER' };
const integers = ['eventCountLimit', 'maxEventCount', 'EXISTS_errorDeclaration', 'EXISTS_sensorElementList'];

function normalize(key, value) {
  if (key === 'eventType') check(TYPES.includes(value), key, 'invalid event type');
  else if (key === 'EQ_action') check(['ADD', 'DELETE', 'OBSERVE'].includes(value), key, 'invalid action');
  else if (Object.hasOwn(cbv, key)) return term(cbv[key], value, key);
  else {
    uri(value, key);
    check(!key.startsWith('MATCH_') || !/^urn:epc:(?:idpat|pat):/i.test(value), key, 'use exact identifiers in this profile');
  }
  return value;
}

function predicate(key, value) {
  const range = /^(GE|LT)_(eventTime|recordTime|errorDeclaration_Time)$/.exec(key);
  if (range) {
    const cutoff = instant(value, key);
    return e => {
      const time = range[2] === 'errorDeclaration_Time' ? e.errorDeclaration?.declarationTime : e[range[2]];
      return !!time && (range[1] === 'GE' ? instant(time) >= cutoff : instant(time) < cutoff);
    };
  }
  if (integers.includes(key) && key.startsWith('EXISTS_')) {
    check(Number.isSafeInteger(value), key, 'expected integer flag');
    return e => !!e[key.slice(7)];
  }
  let extract = Object.hasOwn(fields, key) && fields[key];
  const specific = /^EQ_(bizTransaction|source|destination)_([a-z][a-z0-9_]+)$/.exec(key);
  if (specific) {
    const [, name, type] = specific;
    const kind = name === 'bizTransaction' ? 'BTT' : 'SDT';
    term(kind, type, key);
    extract = e => e[name + 'List']?.filter(x => x.type && term(kind, x.type) === type).map(x => x[name]);
  }
  check(extract, 'query', 'unsupported query parameter');
  const want = new Set(list(value, key, 1).map(x => normalize(key, x)));
  return e => extract(e)?.some(x => x !== undefined && want.has(normalize(key, x)));
}

function compile(query) {
  object(query, 'query');
  const { orderBy, orderDirection, maxEventCount, eventCountLimit, ...other } = query;
  if (orderBy !== undefined) check(['eventTime', 'recordTime'].includes(orderBy), 'orderBy', 'expected eventTime or recordTime');
  if (orderDirection !== undefined) check(orderBy && ['ASC', 'DESC'].includes(orderDirection), 'orderDirection', 'specify orderBy and ASC or DESC');
  if (eventCountLimit !== undefined) check(orderBy && maxEventCount === undefined, 'eventCountLimit', 'requires orderBy and excludes maxEventCount');
  for (const n of [eventCountLimit, maxEventCount]) {
    if (n !== undefined) check(Number.isSafeInteger(n) && n > 0, 'query', 'expected a positive count');
  }
  const tests = Object.entries(other).map(([k, v]) => predicate(k, v));
  return events => {
    const results = events.filter(e => tests.every(test => test(e)));
    if (maxEventCount !== undefined) check(results.length <= maxEventCount, 'maxEventCount', 'result exceeds limit', 'TooLarge');
    if (orderBy) {
      check(results.every(e => e[orderBy]), orderBy, 'all events need this timestamp to sort');
      const direction = orderDirection === 'ASC' ? 1 : -1;
      results.sort((a, b) => {
        const diff = instant(a[orderBy]) - instant(b[orderBy]);
        return diff < 0n ? -direction : diff > 0n ? direction : byTime(a, b);
      });
    }
    return eventCountLimit ? results.slice(0, eventCountLimit) : results;
  };
}

function queryDocument(context, eventList, queryName = 'SimpleEventQuery') {
  return { '@context': context, type: 'EPCISQueryDocument', schemaVersion: '2.0',
    creationDate: new Date().toISOString(), epcisBody: { queryResults: { queryName, resultsBody: { eventList } } } };
}

function parameters(params) {
  const query = Object.create(null);
  for (const [k, v] of params) {
    check(!Object.hasOwn(query, k), 'query', 'use a comma-separated OR list instead of repeating a parameter');
    if (integers.includes(k)) {
      check(/^\d+$/.test(v), k, 'expected an integer');
      query[k] = Number(v);
    } else if (/^(GE_|LT_|order)/.test(k)) query[k] = v;
    else query[k] = v.split(',');
  }
  return query;
}

module.exports = { compile, parameters, queryDocument };
