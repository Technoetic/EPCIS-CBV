'use strict';

// Signed envelopes and masked files that a careful reader would not accept,
// or would accept and this tool refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const { maskEvents } = require('../kits/full/epcis/dte.cjs');

const secret = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const uuid = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (n, more) => ({ type: 'ObjectEvent', eventID: uuid(n), eventTime: '2026-05-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
  action: 'OBSERVE', bizStep: 'shipping', epcList: ['https://id.gs1.org/01/09521234543213/21/S' + n], ...more });
const document = (eventList, ext) => ({ '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', ...(ext ? [ext] : [])],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-02T00:00:00Z', epcisBody: { eventList } });
const sensed = (...sensorReport) => ({ sensorElementList: [{ sensorReport }] });

// --- masking ----------------------------------------------------------------
const FULL = { value: 37.123456, minValue: 37.1, maxValue: 37.2, meanValue: 37.15, sDev: 0.01, percRank: 50, percValue: 37.16, uom: 'DD', booleanValue: true,
  stringValue: '37.123456', hexBinaryValue: '25c0', 'ext:lat': 37.123456 };
const masked = more => {
  const { events, masking } = maskEvents(document([event(1, sensed({ ...FULL, ...more }))], { ext: 'https://example.com/own/' }), { secret });
  return { report: events[0].sensorElementList[0].sensorReport[0], removed: masking.removed };
};
const NUMBERS = ['value', 'minValue', 'maxValue', 'meanValue', 'sDev', 'percRank', 'percValue', 'uom', 'booleanValue'];

test('a reading of a type that the standard does not define keeps no number, unit or text', () => {
  for (const more of [{ type: 'https://example.com/voc/Latitude' }, { type: 'https://example.com/voc/ContractPrice', component: 'x' }, { type: 'ext:Latitude' },
    // The name of a standard term of another kind is no measurement type.
    { type: 'shipping' }, { type: 'https://ref.gs1.org/voc/Latitude' },
    // Standard types that can name the place.
    { type: 'Altitude' }, { type: 'https://ref.gs1.org/voc/Altitude' }, { type: 'Length', component: 'altitude' }, { type: 'Angle' },
    { type: 'Angle', component: 'latitude' }, { type: 'Angle', component: 'cbv:Comp-longitude' }, { type: 'Temperature', component: 'https://example.com/lat' },
    { type: 'Length', component: 'x', coordinateReferenceSystem: 'https://example.com/crs' }]) {
    const { report, removed } = masked(more);
    assert.doesNotMatch(JSON.stringify(report), /37\.|"DD"|25c0/, JSON.stringify(more));
    for (const key of [...NUMBERS, 'stringValue', 'hexBinaryValue']) {
      assert.equal(key in report, false, JSON.stringify(more) + ' ' + key);
      assert.equal(removed['sensorElementList[].sensorReport[].' + key], 1, key);
    }
  }
});

test('a reading of a standard type stays as it is, in every spelling of the type', () => {
  for (const more of [{ type: 'Temperature' }, { type: 'https://ref.gs1.org/voc/Temperature' }, { type: 'gs1:Temperature' }, { type: 'Mass' },
    { type: 'Acceleration', component: 'x' }, { type: 'Acceleration', component: 'cbv:Comp-x' }, { type: 'Angle', component: 'x' }, { type: 'Length' }]) {
    const { report } = masked(more);
    assert.deepEqual(NUMBERS.map(k => report[k]), NUMBERS.map(k => FULL[k]), JSON.stringify(more));
    assert.deepEqual([report.type, report.component], [more.type, more.component]);
  }
});
