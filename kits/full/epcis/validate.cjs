'use strict';

const { TYPES, OFFSET, check, object, list, distinct, instant, uri, term, context } = require('./profile.cjs');

const COMMON = 'type eventID eventTime eventTimeZoneOffset recordTime errorDeclaration certificationInfo bizStep disposition readPoint bizLocation bizTransactionList sourceList destinationList sensorElementList';
const EXTRA = {
  ObjectEvent: 'action epcList quantityList persistentDisposition ilmd',
  AggregationEvent: 'action parentID childEPCs childQuantityList',
  AssociationEvent: 'action parentID childEPCs childQuantityList',
  TransactionEvent: 'action parentID epcList quantityList',
  TransformationEvent: 'inputEPCList inputQuantityList outputEPCList outputQuantityList transformationID persistentDisposition ilmd',
};
const UOM = /^[A-Z0-9]{2,3}$/;

// ext is left out where the standard has no extension point.
function fields(obj, names, path, ext) {
  const known = names.split(' ');
  for (const k of Object.keys(object(obj, path))) {
    if (known.includes(k)) continue;
    const m = /^(\w+):([A-Za-z_][A-Za-z0-9._-]*)$/.exec(k);
    // The GS1 context declares these prefixes itself.
    check(!ext || !m || !['cbvmda', 'gs1'].includes(m[1]), path + '.' + k, 'the standard allows this field, but this version reads only fields with a prefix of your own. ' +
      'If you write the document, declare a prefix such as ext in @context and write ext:' + m?.[2], 'Unsupported');
    check(ext && m && Object.hasOwn(ext, m[1]), /^[\w:.-]{1,80}$/.test(k) ? path + '.' + k : path, 'unsupported field or undeclared extension');
    check(['string', 'boolean', 'number'].includes(typeof obj[k]), path + '.' + k, 'the standard allows nested or repeated content here, but this ' +
      'version reads scalar extensions only. If you write the document, give each value a name of its own', 'Unsupported');
  }
}

function uris(values, path) {
  if (values === undefined) return [];
  return distinct(list(values, path).map((x, i) => uri(x, path + '[' + i + ']')), path);
}

function quantities(values, path) {
  if (values === undefined) return [];
  const keys = [];
  list(values, path).forEach((q, i) => {
    const p = path + '[' + i + ']';
    fields(q, 'epcClass quantity uom', p);
    keys.push(uri(q.epcClass, p + '.epcClass'));
    if (q.quantity === undefined) {
      check(q.uom === undefined, p, 'a unit requires a quantity');
      return;
    }
    check(Number.isFinite(q.quantity) && q.quantity > 0 &&
      (q.uom === undefined ? Number.isSafeInteger(q.quantity) : typeof q.uom === 'string' && UOM.test(q.uom)),
    p, 'expected a positive integer count or a positive amount with a unit');
  });
  // The same lot in two amounts, for example from two pallets, is normal.
  return keys;
}

function sensors(values, path, ext, when) {
  list(values, path, 1).forEach((element, i) => {
    const p = path + '[' + i + ']';
    fields(element, 'sensorMetadata sensorReport', p, ext);
    const meta = element.sensorMetadata === undefined ? {} : object(element.sensorMetadata, p + '.sensorMetadata');
    fields(meta, 'time deviceID deviceMetadata rawData startTime endTime dataProcessingMethod bizRules', p, ext);
    const end = 'endTime' in meta ? instant(meta.endTime, p + '.endTime') : when;
    check(end <= when, p, 'sensor interval ends after the event');
    if ('startTime' in meta) check(instant(meta.startTime, p + '.startTime') < end, p, 'empty or inverted sensor interval');
    if ('time' in meta) check(instant(meta.time, p + '.time') <= when, p, 'measurement follows the event');
    const links = ['deviceID', 'deviceMetadata', 'rawData', 'dataProcessingMethod', 'bizRules'];
    for (const k of links) if (k in meta) uri(meta[k], p + '.' + k);
    list(element.sensorReport, p + '.sensorReport', 1).forEach((r, j) => {
      const key = p + '.sensorReport[' + j + ']';
      fields(r, 'type exception deviceID deviceMetadata rawData dataProcessingMethod bizRules time microorganism chemicalSubstance coordinateReferenceSystem value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom', key, ext);
      check(typeof r.type === 'string' && r.type.length > 0, key, 'sensor type required');
      if ('time' in r) check(instant(r.time, key + '.time') <= when, key, 'measurement follows the event');
      for (const k of [...links, 'uriValue', 'microorganism', 'chemicalSubstance', 'coordinateReferenceSystem']) if (k in r) uri(r[k], key + '.' + k);
      if ('uom' in r) check(typeof r.uom === 'string' && UOM.test(r.uom), key, 'invalid unit');
      for (const k of ['value', 'minValue', 'maxValue', 'meanValue', 'sDev', 'percRank', 'percValue']) {
        if (k in r) check(Number.isFinite(r[k]), key + '.' + k, 'expected a number');
      }
      check(!(r.minValue > r.maxValue || r.sDev < 0), key, 'invalid sensor statistics');
      if ('booleanValue' in r) check(typeof r.booleanValue === 'boolean', key, 'expected booleanValue');
      if ('stringValue' in r) check(typeof r.stringValue === 'string', key, 'expected stringValue');
      if ('hexBinaryValue' in r) check(typeof r.hexBinaryValue === 'string' && /^(?:[a-f0-9]{2})*$/i.test(r.hexBinaryValue), key, 'expected hexBinaryValue');
    });
  });
}

function validateEvent(ev, ext = {}, path = 'event') {
  const at = name => path + '.' + name;
  object(ev, path);
  check(TYPES.includes(ev.type), at('type'), 'expected one of the five EPCIS event types');
  fields(ev, COMMON + ' ' + EXTRA[ev.type], path, ext);
  uri(ev.eventID, at('eventID'));
  const when = instant(ev.eventTime, at('eventTime'));
  check(typeof ev.eventTimeZoneOffset === 'string' && OFFSET.test(ev.eventTimeZoneOffset),
    at('eventTimeZoneOffset'), 'expected an offset from -14:00 to +14:00');
  if ('recordTime' in ev) instant(ev.recordTime, at('recordTime'));
  for (const k of ['parentID', 'transformationID']) if (k in ev) uri(ev[k], at(k));
  if (ev.type !== 'TransformationEvent') {
    check(['ADD', 'OBSERVE', 'DELETE'].includes(ev.action), at('action'), 'expected ADD, OBSERVE or DELETE');
  }
  for (const k of ['readPoint', 'bizLocation']) {
    if (!(k in ev)) continue;
    fields(ev[k], 'id', at(k), ext);
    uri(ev[k].id, at(k) + '.id');
  }
  if ('bizStep' in ev) term('BizStep', ev.bizStep, at('bizStep'));
  if ('disposition' in ev) term('Disp', ev.disposition, at('disposition'));
  if ('persistentDisposition' in ev) {
    const pd = ev.persistentDisposition;
    const p = at('persistentDisposition');
    fields(pd, 'set unset', p);
    check(Object.keys(pd).length, p, 'expected set or unset');
    distinct(Object.values(pd).flatMap(a => list(a, p, 1).map(t => term('Disp', t, p))), p);
  }
  if ('certificationInfo' in ev) uris([].concat(ev.certificationInfo), at('certificationInfo'));
  if ('sensorElementList' in ev) sensors(ev.sensorElementList, at('sensorElementList'), ext, when);
  if ('ilmd' in ev) {
    check(ev.type === 'TransformationEvent' || ev.action === 'ADD', at('ilmd'), 'ILMD needs a transformation or an ObjectEvent ADD');
    fields(ev.ilmd, '', at('ilmd'), ext);
  }
  for (const k of ['bizTransaction', 'source', 'destination']) {
    const key = k + 'List';
    if (!(key in ev)) continue;
    list(ev[key], at(key), 1).forEach((item, i) => {
      const p = at(key) + '[' + i + ']';
      fields(item, k + ' type', p);
      uri(item[k], p + '.' + k);
      if (k !== 'bizTransaction' || 'type' in item) term(k === 'bizTransaction' ? 'BTT' : 'SDT', item.type, p + '.type');
    });
  }
  if ('errorDeclaration' in ev) {
    const err = ev.errorDeclaration;
    const p = at('errorDeclaration');
    fields(err, 'declarationTime reason correctiveEventIDs', p, ext);
    check(instant(err.declarationTime, p + '.declarationTime') >= when, p, 'declaration precedes event');
    if ('reason' in err) term('ER', err.reason, p + '.reason');
    check(!uris(err.correctiveEventIDs, p + '.correctiveEventIDs').includes(ev.eventID), p, 'self correction');
  }

  const ids = (key, qty) => [...uris(ev[key], at(key)), ...quantities(ev[qty], at(qty))];
  if (ev.type === 'TransformationEvent') {
    const input = ids('inputEPCList', 'inputQuantityList');
    const output = ids('outputEPCList', 'outputQuantityList');
    check((input.length && output.length) || (ev.transformationID && input.length + output.length),
      path, 'expected input and output, or at least one side with a transformationID');
  } else if (ev.type === 'ObjectEvent' || ev.type === 'TransactionEvent') {
    const count = ids('epcList', 'quantityList').length;
    if (ev.type === 'ObjectEvent') {
      check(count || (ev.action === 'OBSERVE' && ev.sensorElementList && ev.readPoint), path,
        'expected objects or a physical location observation with sensors and a readPoint');
    } else {
      check(ev.bizTransactionList?.length && (count || (ev.action === 'DELETE' && !ev.parentID)),
        path, 'transaction requires business transactions and objects, or DELETE all without parentID');
    }
  } else {
    const children = ids('childEPCs', 'childQuantityList');
    check(ev.parentID || (ev.type === 'AggregationEvent' && ev.action === 'OBSERVE'), at('parentID'), 'missing parent');
    check(children.length || ev.action === 'DELETE', path, 'expected children or DELETE all');
    check(!children.includes(ev.parentID), path, 'parent cannot contain itself');
  }
  return ev;
}

function envelope(doc, allowQuery = false) {
  const ext = context(object(doc, 'document')['@context']);
  const query = doc.type === 'EPCISQueryDocument' && allowQuery;
  check((query || doc.type === 'EPCISDocument') && doc.schemaVersion === '2.0',
    'document', 'expected EPCISDocument with schemaVersion 2.0');
  instant(doc.creationDate, 'creationDate');
  const body = object(doc.epcisBody, 'epcisBody');
  const events = query ? body.queryResults?.resultsBody?.eventList : body.eventList;
  list(events, 'eventList', query ? 0 : 1);
  check(events.length <= (query ? 10000 : 1000), 'eventList', 'profile event limit exceeded', 'TooLarge');
  return { events, ext };
}

function validateDocument(doc, allowQuery = false) {
  const { events, ext } = envelope(doc, allowQuery);
  events.forEach((ev, i) => validateEvent(ev, ext, 'eventList[' + i + ']'));
  return events;
}

module.exports = { validateDocument, validateEvent, envelope };
