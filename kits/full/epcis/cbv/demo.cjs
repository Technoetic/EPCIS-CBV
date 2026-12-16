'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { readJSON } = require('../input.cjs');
const { entries, summary } = require('./catalog.cjs');
const { review } = require('./review.cjs');
const { matchParty } = require('./party.cjs');

const example = name => readJSON(path.join(__dirname, '../../examples/cbv', name));

function demo() {
  const cases = [];
  function compare(title, file, field, before, after, note, mutate) {
    const docs = [example(file + '.json')];
    if (file === 'fix') docs.unshift(example('base.json'));
    const results = data => ['compliant', 'compatible'].map(profile => {
      const { valid, warnings, findings } = review(data, profile);
      return { profile, valid, warnings, findings };
    });
    const original = results(docs);
    mutate(docs.at(-1).epcisBody.eventList);
    cases.push({ title, field, before, after, note, original, changed: results(docs) });
  }
  compare('업무 단계', 'base', 'bizStep', 'shipping', '필드 생략',
    '발신할 때는 모든 사건에 업무 단계를 기록합니다. 수신 시 단계가 비어 있으면 출하로 추정할 수 없습니다.',
    ([e]) => { delete e.bizStep; });
  compare('사설 상태', 'base', 'disposition', 'in_transit', 'https://example.org/vocab/quality-hold',
    '거래처가 정의한 상태는 수신할 수 있습니다. 실제 업무에서 무엇을 뜻하는지 먼저 합의하세요.',
    ([e]) => { e.disposition = 'https://example.org/vocab/quality-hold'; });
  compare('당사자와 물건', 'route', 'epcList[0]', 'https://id.gs1.org/00/123456789012345675', 'urn:epc:id:pgln:0614141.00001',
    '물류 단위는 SSCC로 식별합니다. PGLN은 소유하거나 점유하는 당사자를 가리킵니다.',
    ([e]) => { e.epcList[0] = e.destinationList[0].destination; });
  compare('검수 상태', 'check', 'persistentDisposition.unset[0]', 'completeness_inferred', 'completeness_verified',
    '실물을 확인한 뒤 추정 상태를 해제하고 확인 상태를 설정합니다. 한 사건에서 같은 상태를 설정하고 해제할 수 없습니다.',
    ([, e]) => { e.persistentDisposition.unset = ['completeness_verified']; });
  compare('온도 단위', 'temp', 'sensorReport[0].uom', 'CEL', 'KGM',
    '측정량은 온도입니다. CEL은 섭씨 온도, KGM은 질량 단위입니다. 온도 수치와 경보 발생 여부는 별개로 보냅니다.',
    ([e]) => { e.sensorElementList[0].sensorReport[0].uom = 'KGM'; });
  compare('가속도 성분', 'xyz', 'sensorReport[0].component', 'x', 'X',
    '3축 가속도는 x, y, z로 기록합니다. 대소문자를 바꾸면 표준 성분으로 인식하지 못합니다.',
    ([e]) => { e.sensorElementList[0].sensorReport[0].component = 'X'; });
  compare('정정 사유', 'fix', 'errorDeclaration.reason', 'incorrect_data', 'did_not_occur',
    '정정 사건이 연결돼 있습니다. 사건 자체가 없었다는 선언에 대체 사건 ID를 붙이면 발신 검사를 통과할 수 없습니다.',
    ([e]) => { e.errorDeclaration.reason = 'did_not_occur'; });
  compare('수령 후 상태', 'check', 'disposition', 'in_progress', 'in_transit',
    '수령한 뒤에도 운송 중이라면 업무 흐름을 확인합니다. 두 코드가 모두 유효하므로 경고만 표시합니다.',
    ([e]) => { e.disposition = 'in_transit'; });
  const party = matchParty(example('route.json'), example('mapping.json'), example('entity.jsonld'));
  return { catalog: summary(), cases, party };
}

// This function executes in the standalone HTML file. Only fixed synthetic
// fixtures go into the file. The search box is a local text filter.
function mount(data, terms) {
  const el = id => document.getElementById(id);
  const node = (name, text) => {
    const item = document.createElement(name);
    item.textContent = text;
    return item;
  };
  const groupNames = {
    BizStep: '업무 단계', Disp: '상태', BTT: '거래 유형', SDT: '출발·도착 역할',
    ER: '정정 사유', MeasurementType: '측정량', SensorAlertType: '경보', Comp: '성분',
  };
  let changed = true;
  data.cases.forEach((item, i) => el('case').add(new Option((i + 1) + '. ' + item.title, String(i))));
  Object.entries(data.catalog.groups).forEach(([key, count]) =>
    el('group').add(new Option(groupNames[key] + ' (' + count + ')', key)));
  function show() {
    const item = data.cases[Number(el('case').value)];
    el('before').setAttribute('aria-pressed', String(!changed));
    el('after').setAttribute('aria-pressed', String(changed));
    el('field').textContent = item.field;
    el('value').textContent = changed ? item.after : item.before;
    el('note').textContent = item.note;
    const results = changed ? item.changed : item.original;
    results.forEach((r, i) => {
      const out = el(r.profile);
      out.className = r.valid ? (r.warnings ? 'warn' : 'pass') : 'fail';
      out.replaceChildren(node('span', (i ? '수신' : '발신') + ' · ' + r.profile),
        node('strong', r.valid ? (r.warnings ? '경고와 함께 통과' : '통과') : '오류로 보류'));
      const first = r.findings.find(f => f.severity === 'error') || r.findings[0];
      if (first) out.append(node('code', first.code), node('small', first.path.replace(/^documents\[\d+\]\./, '')));
    });
  }
  function filter() {
    const group = el('group').value, query = el('search').value.trim().toLowerCase();
    const matches = terms.filter(t => (!group || group === t.group) &&
      [t.labelKo, groupNames[t.group], t.group, t.term, t.web, t.urn, ...t.fields].some(s => s?.toLowerCase().includes(query)));
    el('count').textContent = matches.length + '개';
    el('items').replaceChildren();
    if (!matches.length) el('items').append(node('p', '일치하는 값이 없습니다. 검색어나 어휘군을 바꿔 보세요.'));
    for (const t of matches) {
      const row = document.createElement('details'), head = document.createElement('summary');
      head.append(node('code', t.term), node('b', t.labelKo), node('span', groupNames[t.group]));
      row.append(head);
      const meta = document.createElement('dl');
      const field = (name, value) => meta.append(node('dt', name), node('dd', value));
      field('필드', t.fields.join(' · '));
      field('웹 URI', t.web);
      field('URN', t.urn || 'CBV에 대응하는 URN 없음');
      if (t.addedSince122) field('판본', '1.2.2 이후 추가');
      if (t.deprecated) field('상태', '사용 중단 권고');
      row.append(meta);
      el('items').append(row);
    }
  }
  el('case').onchange = () => { changed = true; show(); };
  el('before').onclick = () => { changed = false; show(); };
  el('after').onclick = () => { changed = true; show(); };
  el('search').oninput = el('group').onchange = filter;
  el('clear').onclick = () => { el('search').value = el('group').value = ''; filter(); el('search').focus(); };
  show();
  filter();
}

function render() {
  const args = [demo(), entries].map(value => JSON.stringify(value).replaceAll('<', '\\u003c')).join(',');
  const js = '(' + mount.toString().replaceAll('\r\n', '\n') + ')(' + args + ');';
  const hash = createHash('sha256').update(js).digest('base64');
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<title>EPCIS &amp; CBV · 발신과 수신 검사 실습</title>
<style>
:root{--ink:#142d37;--sub:#45626a;--line:#ceddda;--teal:#00695c;--mono:Consolas,ui-monospace,monospace}
*{box-sizing:border-box}
body{margin:0;background:#f3f6f4;color:var(--ink);font:15px/1.6 "Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
h1,h2,p,dl{margin:0}p,small,dt,summary span,footer{color:var(--sub)}
header{background:var(--ink);color:#d8e4e5;font-size:13px}
header b{color:#88efc6;font:700 19px var(--mono)}
header div,main{max-width:1020px;padding:0 30px;margin:auto}
header div,.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
header div{height:60px}header a{color:inherit;text-underline-offset:4px}
main{padding-block:36px}h1{font-size:clamp(25px,4vw,36px);line-height:1.3;letter-spacing:-.035em;margin-bottom:8px}
h2{font-size:23px;letter-spacing:-.02em}h2 span{font-size:14px;color:var(--teal)}
section{padding:24px;background:white;border:1px solid var(--line);border-radius:16px;margin:22px 0}
button,select,input{font:inherit;min-width:0;min-height:44px;border-radius:8px;color:inherit;background:white;border:1px solid #9bb2b0;padding:8px 12px}
select,button,summary{cursor:pointer}select{flex:1}
button:hover,summary:hover{background:#eef6f4}
button[aria-pressed=true]{background:var(--ink);color:white;border-color:var(--ink)}
:focus-visible{outline:3px solid #057abb;outline-offset:3px}
.controls{flex:1;display:flex;gap:12px;align-items:center}
.toggle{display:flex;gap:6px}.toggle button{padding-inline:20px;font-weight:650}
.grid{display:grid;grid-template-columns:1.35fr 1fr 1fr;gap:12px;margin:18px 0}
.grid>div{padding:16px;border-radius:10px;background:#edf2f5;min-width:0}
.grid span,#field{display:block;font-size:13px;font-weight:600}
#value,.grid strong{display:block;font-size:20px;font-weight:700;margin-top:6px;line-height:1.35}
.grid .pass{background:#dcf5ea;color:#00594e}.grid .fail{background:#ffebe4;color:#902b14}.grid .warn{background:#fff3cf;color:#6d4d06}
code,dd{font-family:var(--mono)}.grid code,.grid small{display:block;word-break:break-word}
.grid div>code{font-size:13px;margin-top:4px}.grid small{font-size:12px;color:inherit}
#note{border-left:3px solid var(--teal);padding:2px 14px}
.filters{margin:18px 0 10px}.filters input{flex:2}.filters select{flex:1}
#items{max-height:420px;overflow:auto;padding:4px}
details{border-top:1px solid var(--line)}
summary{display:grid;grid-template-columns:1.6fr 1fr .68fr 18px;gap:10px;align-items:center;padding:12px}
summary:after{content:'+';color:var(--teal);font:20px var(--mono)}
details[open] summary:after{content:'−'}
summary code{font-weight:700;color:var(--teal);font-size:15px}
dl{padding:16px;background:#f4f7f6;font-size:14px;display:grid;grid-template-columns:64px 1fr;gap:8px}
dd{margin:0}footer{font-size:13px}
@media(max-width:700px){
 header div,main{padding-inline:16px}header b{font-size:16px}main{padding-block:22px}
 section{padding:14px}.grid{grid-template-columns:1fr 1fr;gap:7px;margin:12px 0}
 .grid>div{padding:12px}.grid>div:first-child{grid-column:1/-1}
 #value,.grid strong{font-size:17px}.row{flex-wrap:wrap;gap:8px}
 .controls,.filters input{flex:1 1 100%}.toggle,.toggle button{flex:1}
 summary{grid-template-columns:1fr 86px 14px;gap:4px 8px;padding:10px 4px}
 summary code{grid-column:1/3;font-size:14px}summary span{font-size:12px;text-align:right}
 summary:after{grid-area:1/3/3/4}dl{font-size:13px;padding:10px}
}
</style>
</head>
<body>
<header><div><b>EPCIS &amp; CBV</b><a href="#catalog">어휘 사전으로 이동 ↓</a></div></header>
<main>
<h1>이 사건을 거래처에 보내도 될까요?</h1>
<p>예시 사건에서 한 항목만 바꾸고, 발신과 수신 검사가 어떻게 달라지는지 살펴보세요.</p>
<noscript>이 파일의 실습과 검색에는 자바스크립트가 필요합니다.</noscript>
<section aria-label="사건 비교">
  <div class="row">
    <div class="controls"><label for="case"><b>실습 선택</b></label><select id="case"></select></div>
    <div class="toggle" role="group" aria-label="비교할 값"><button id="before">원본</button><button id="after">변경값</button></div>
  </div>
  <div aria-live="polite" aria-atomic="true">
    <div class="grid">
      <div><code id="field"></code><code id="value"></code></div>
      <div id="compliant"></div><div id="compatible"></div>
    </div>
    <p id="note"></p>
  </div>
</section>
<section id="catalog" aria-label="GS1 CBV 사전">
  <h2>GS1 CBV 어휘 사전 <span id="count" role="status"></span></h2>
  <p>항목을 펼치면 적용 필드와 웹 URI, 대응하는 URN을 볼 수 있습니다. 실제 값의 대소문자는 구분합니다.</p>
  <div class="row filters">
    <input type="search" id="search" placeholder="출하, shipping, Comp-x 등으로 검색" aria-label="어휘 검색">
    <select id="group" aria-label="어휘군"><option value="">모든 어휘군</option></select>
    <button id="clear">초기화</button>
  </div>
  <div id="items" role="region" aria-label="검색 결과" tabindex="0"></div>
</section>
<footer>GS1 EPCIS 2.0.1 · CBV 2.0.0 · 합성 예제만 사용합니다. 네트워크 연결 없이 동작하며 GS1 인증을 판정하지 않습니다.</footer>
</main>
<script>${js}</script>
</body></html>`;
}

module.exports = { demo, render };
