'use strict';

// Render the bundled synthetic exercise only. Nothing is read from the
// application workspace. Replay and the CLI share the same projection.
const { createHash } = require('node:crypto');
const { history } = require('./history.cjs');
const { trace } = require('./trace.cjs');
const events = doc => doc.epcisBody.eventList;

function scenarios(doc, corrections) {
  const seed = events(doc);
  const first = seed[0];
  const root = first.inputQuantityList[0].epcClass;
  const ids = first.outputEPCList;
  const all = history([doc]);
  const delayed = history([{ ...doc, epcisBody: { eventList: seed.filter((_, i) => i !== 3) } }]);
  const corrected = history([doc, corrections]);
  const labels = ['원료 투입과 생산', '팔레트 등록', '두 제품 포장', '제품 B 해체',
    '제품 B 부적합', '팔레트 출하', '팔레트 수령', '제품 A 해체'];
  return [all, delayed, corrected].map((h, mode) => seed.map((event, i) => {
    const out = trace(h, root, event.eventTime);
    const shipment = out.shipments[0];
    const record = i === 5 && mode === 2 ? events(corrections)[1] : event;
    const members = out.packaging[0]?.members || [];
    const missing = mode === 1 && i === 3;
    const serials = ids.map(id => ({
      label: id.split('/').at(-1), packed: members.includes(id),
      shipped: out.shipped.includes(id), flagged: out.flags.some(f => f.id === id),
    }));
    const said = list => list.map(x => x.reason + (x.count ? ' ' + x.count : ''));
    return {
      alerts: said(out.alerts), notices: said(out.notices),
      lots: out.lots.flatMap(l => l.shipped.map(q => l.id.split('/').at(-1) + ' ' + q.quantity + (q.uom ? ' ' + q.uom : ''))),
      title: missing ? '해체 기록 미수신' : labels[i],
      time: event.eventTime.slice(11, 16), id: missing ? '' : record.eventID,
      type: record.type, step: record.bizStep, missing,
      members: members.length, serials, counts: out.counts,
      scanned: shipment?.scanned[0], dock: shipment?.readPoint,
      issue: out.flags.some(f => out.shipped.includes(f.id)),
    };
  }));
}

function mount(data) {
  const el = id => document.getElementById(id);
  const modes = Array.from(document.querySelectorAll('[data-mode]'));
  let mode = 0, index = 5;
  const items = data[0].map((_, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    for (const tag of ['time', 'span', 'b']) button.append(document.createElement(tag));
    button.addEventListener('click', () => { index = i; show(); });
    el('steps').append(button);
    return button;
  });
  function show() {
    const row = data[mode][index];
    modes.forEach((button, i) => button.setAttribute('aria-pressed', mode === i));
    items.forEach((button, i) => {
      const event = data[mode][i];
      button.children[0].textContent = event.time;
      button.children[2].textContent = event.title;
      button.setAttribute('aria-current', i === index ? 'step' : 'false');
      button.className = (i <= index ? 'past' : '') + (event.missing ? ' gap' : '');
    });
    el('prev').disabled = !index;
    el('next').disabled = index === items.length - 1;
    el('pos').textContent = (index + 1) + ' / ' + items.length;
    el('when').textContent = row.time + '  ·  ' + row.title;
    el('badge').textContent = row.missing ? 'PENDING' : row.type;
    el('inside').textContent = index === 0 ? '등록 전' : row.members + '개 포장';
    el('inside').classList.toggle('warn', row.issue);
    row.serials.forEach((unit, i) => {
      const card = el('part' + i);
      card.classList.toggle('packed', unit.packed);
      card.classList.toggle('flagged', unit.flagged);
      card.querySelector('small').textContent = 'S/N ' + unit.label;
      card.querySelector('strong').textContent = unit.packed ? '팔레트 안' : '팔레트 밖';
      card.querySelector('em').textContent = unit.flagged ? '부적합' : unit.shipped ? '출하 추론' : '생산 완료';
    });
    el('alerts').hidden = !row.alerts.length;
    el('alerts').textContent = '확인 필요: ' + row.alerts.join(', ');
    el('dispatched').textContent = [row.counts.shipped, ...row.lots].join(' + ');
    el('received').textContent = row.counts.received;
    el('flagged').textContent = row.counts.nonConformant;
    el('summary').textContent = row.issue ? '부적합 판정이 난 B까지 출하 후보에 포함됩니다.'
      : index < 5 ? '출하 기록이 아직 없습니다.' : '출하 시점에 팔레트에 남은 제품은 A입니다.';
    el('explain').textContent = row.issue ? '13:20 해체 기록이 도착하면 과거 포장 상태를 다시 계산해 B를 제외합니다.'
      : index < 5 ? '왼쪽에서 14:30 출하 사건을 선택해 당시 포장 상태를 확인하세요.'
      : mode === 2 ? '원본과 오류 선언을 보존합니다. 대체 사건은 출하 위치만 도크 2로 바꿉니다.'
      : '직접 스캔한 대상은 팔레트 P입니다. 제품 A의 이동은 포장과 해체 기록으로 추론했습니다.';
    el('detail').classList.toggle('warning', row.issue);
    el('scan').textContent = row.scanned || '출하 전';
    el('dock').textContent = row.dock || '출하 전';
    el('event').textContent = row.id || '아직 수신되지 않았습니다.';
    el('status').textContent = row.missing ? '기록 대기' : row.step;
    el('notices').textContent = row.notices.join(', ') || '없음';
  }
  modes.forEach((button, i) => button.addEventListener('click', () => { mode = i; show(); }));
  el('prev').onclick = () => { if (index > 0) { index--; show(); } };
  el('next').onclick = () => { if (index + 1 < items.length) { index++; show(); } };
  show();
}

function render(doc, corrections) {
  const json = JSON.stringify(scenarios(doc, corrections)).replaceAll('<', '\\u003c');
  const js = '(' + mount.toString().replaceAll('\r\n', '\n') + ')(' + json + ');';
  const hash = createHash('sha256').update(js).digest('base64');
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<title>R7 출하 이력 실습 · EPCIS &amp; CBV</title>
<style>
:root{--ink:#142d37;--line:#d7e1df;--teal:#00695c;--grey:#526b73;--mint:#e1f5ee;--paper:#f1f4f1;--rust:#9b3a17;--mono:Consolas,ui-monospace,monospace}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--paper);font:15px/1.55 "Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all}
button{color:inherit;cursor:pointer;font:inherit}button:focus-visible,summary:focus-visible{outline:3px solid #009482;outline-offset:3px}button:disabled{opacity:.36;cursor:default}
header{background:var(--ink);color:#fbfcfa}header div,main{max-width:1100px;padding:0 30px;margin:auto}header div,.row,.mode,.pager{display:flex;align-items:center;justify-content:space-between;gap:12px}
header div{height:60px}header b{font:700 17px var(--mono);letter-spacing:1px}header i{font-style:normal;color:#7ae7be}header span{color:#c4dad9;font-size:13px}
main{padding-top:30px;padding-bottom:32px}.intro{margin-bottom:24px;flex-wrap:wrap}h1,h2,h3,p{margin:0}h1{font-size:clamp(24px,3vw,33px);letter-spacing:-1px;line-height:1.35}h2{font-size:21px;letter-spacing:-.7px}h3{font-size:16px;letter-spacing:-.3px}
p{color:var(--grey);font-size:14px;margin-top:5px}.mode{padding:4px;background:#e0e7e5;border-radius:10px;gap:2px}.mode button{font-size:13px;border:0;padding:10px 13px;background:transparent;border-radius:7px;white-space:nowrap;font-weight:600}
.mode button:hover,.pager button:enabled:hover{background:#edf3ef}.mode [aria-pressed=true],.mode [aria-pressed=true]:hover{background:#fff;color:var(--teal);box-shadow:0 1px 4px #05271c26}
.grid{display:grid;grid-template-columns:300px minmax(0,1fr);gap:18px}.card{background:#fff;border:1px solid var(--line);border-radius:15px;padding:22px}.ledger{padding:22px 14px 14px}.ledger>.row,.pager{padding:0 9px}
time,.num,.tag,small{font:13px var(--mono);color:var(--grey)}.tag{font-size:12px;color:var(--teal);background:var(--mint);border-radius:6px;padding:6px 8px}
#steps{margin:17px 0 13px}#steps button{border:none;background:transparent;width:100%;text-align:left;padding:14px 12px;display:flex;align-items:center;gap:16px;border-radius:8px;font-size:14px;color:var(--grey)}
#steps button:hover{background:#f2f5f4}#steps span{position:relative;display:block;width:11px;height:11px;border-radius:50%;border:2px solid #abbeba;background:#fff}
#steps span:before,#steps span:after{position:absolute;left:2.5px;height:20px;width:2px;background:var(--line);content:""}#steps span:before{bottom:10px}#steps span:after{top:10px}
#steps button:first-child span:before,#steps button:last-child span:after{display:none}
#steps .past span{background:var(--teal);border-color:var(--teal)}#steps .gap span{background:#d25c2a;border-color:#d25c2a}
#steps [aria-current=step],#steps [aria-current=step]:hover{background:var(--mint);color:var(--teal)}#steps [aria-current=step] span{box-shadow:0 0 0 4px #c3e7dc}
#steps b{font-weight:600}.pager{border-top:1px solid var(--line);padding-top:14px}.pager button{border:1px solid var(--line);background:#fff;border-radius:7px;padding:6px 14px;font-size:13px}
.stage{padding:24px 26px}.stage>.row{flex-wrap:wrap}.panel{margin:20px 0 0;border:1px solid var(--line);border-radius:12px;padding:18px;background:linear-gradient(105deg,#f3f7f6,#ebf2f1)}
.panel>.row{margin-bottom:14px}.panel .num{font-size:12px}.parts{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.unit{border:1px dashed #a8bcb7;background:#fff;border-radius:10px;padding:15px;display:grid;grid-template-columns:42px 1fr;align-items:center;gap:3px 13px}
.unit b{font:700 23px var(--mono);background:var(--ink);color:white;padding:10px;text-align:center;grid-row:1/3;border-radius:7px}.unit strong{font-size:15px}.unit em{grid-column:1/3;color:var(--grey);font-size:13px;font-style:normal;padding-top:9px;margin-top:10px;border-top:1px solid var(--line)}
.packed{border:1px solid #69b5a1;box-shadow:inset 0 3px var(--teal)}.packed b{background:var(--teal)}.packed em{color:var(--teal)}.flagged b{background:var(--rust)}.flagged em,.warn{color:var(--rust);font-weight:bold}
.totals{display:grid;grid-template-columns:repeat(3,1fr);margin:21px 0}.totals div{padding:0 18px;border-left:1px solid var(--line);display:flex;align-items:center;gap:14px;font-size:14px;color:var(--grey)}.totals div:first-child{padding-left:0;border:0}
.totals b{font:700 26px var(--mono);color:var(--ink)}#detail{background:var(--mint);border-left:4px solid var(--teal);padding:16px 17px;border-radius:0 9px 9px 0}#detail p{line-height:1.7;color:#31534e}#detail.warning{border-color:var(--rust);background:#fff0e5}#detail.warning p{color:#804727}
details{border-top:1px solid var(--line);margin-top:18px;padding-top:13px}summary{cursor:pointer;font-size:13px;font-weight:bold;color:var(--grey)}
dl{display:grid;grid-template-columns:86px minmax(0,1fr);font-size:13px;gap:6px;margin-bottom:0}dd{margin:0;font-family:var(--mono);overflow-wrap:anywhere}dt{color:var(--grey)}footer{font-size:12px;color:var(--grey);margin-top:15px}
@media(max-width:900px){.grid{grid-template-columns:252px minmax(0,1fr)}.stage{padding:19px}.totals div{display:block;padding:0 12px}.totals b{display:block}.unit{grid-template-columns:30px 1fr;padding:11px;gap:3px 9px}.unit b{font-size:19px;padding:8px}.panel{padding:12px}}
@media(max-width:740px){header div,main{padding-left:16px;padding-right:16px}main{padding-top:20px}.intro{margin-bottom:14px}.grid{display:flex;flex-direction:column;gap:12px}.mode{width:100%;justify-content:stretch}.mode button{flex:1;padding:10px 3px;font-size:12px}
header span{font-size:11px}header b{font-size:14px}h2{font-size:18px}#steps{display:grid;grid-template-columns:repeat(4,1fr);gap:3px;margin:10px 0}#steps button{display:block;font-size:11px;padding:5px 2px;text-align:center}#steps span{display:none}#steps b{display:block}#steps .gap b{color:var(--rust)}.ledger{padding:12px 8px}.pager{padding-top:8px}.stage{padding:16px}.stage>.row{gap:5px}.parts{gap:7px}.unit{display:block;text-align:center}.unit b{display:inline-block;padding:3px 10px}.unit em,.unit strong,.unit small{display:block;margin-top:6px}.unit small{font-size:11px}.panel{margin-top:12px}.panel .num{display:none}.totals div{font-size:12px}.totals{margin:15px 0}#detail{padding:13px}#detail p{font-size:13px}}
</style>
</head>
<body>
<header><div><b><i>EPCIS &amp; CBV</i></b><span>실습용 합성 데이터</span></div></header>
<main>
<section class="intro row"><div><h1>팔레트 P에 실린 제품은?</h1><p>원료 R7 2 kg으로 만든 두 제품의 이력을 따라갑니다.</p></div>
<div class="mode" role="group" aria-label="비교할 이력"><button data-mode="0">기준 이력</button><button data-mode="1">해체 기록 지연</button><button data-mode="2">출하 도크 정정</button></div></section>
<div class="grid">
<section class="ledger card"><div class="row"><h3>사건 기록</h3><span class="num">12.16 · KST</span></div>
<nav id="steps" aria-label="사건 선택"></nav>
<div class="pager"><button id="prev">← 이전</button><span class="num" id="pos"></span><button id="next">다음 →</button></div>
</section>
<section class="stage card" aria-live="polite">
<div class="row"><h2 id="when"></h2><span class="tag" id="badge"></span></div>
<div class="panel"><div class="row"><h3>팔레트 P <span class="num">· SSCC 123456789012345675</span></h3><b id="inside"></b></div>
<div class="parts">
<div id="part0" class="unit"><b>A</b><small></small><strong></strong><em></em></div>
<div id="part1" class="unit"><b>B</b><small></small><strong></strong><em></em></div>
</div></div>
<p id="alerts" class="warn" hidden></p>
<div class="totals"><div>출하 후보 <b id="dispatched"></b></div><div>수령 추론 <b id="received"></b></div><div>부적합 <b id="flagged"></b></div></div>
<div id="detail"><h3 id="summary"></h3><p id="explain"></p></div>
<details><summary>이벤트 ID와 출하 근거 보기</summary>
<dl><dt>선택 사건</dt><dd id="event"></dd><dt>업무 단계</dt><dd id="status"></dd><dt>스캔 대상</dt><dd id="scan"></dd><dt>출하 위치</dt><dd id="dock"></dd><dt>참고</dt><dd id="notices"></dd></dl></details>
</section>
</div>
<footer>2026년 12월 16일 · GS1 EPCIS 2.0 · 모든 시각은 한국 표준시입니다. 이 파일은 네트워크 연결 없이 동작합니다.</footer>
<noscript>이 실습은 브라우저에서 JavaScript를 사용합니다. 같은 결과를 명령줄의 epcis demo로 확인할 수 있습니다.</noscript>
</main><script>${js}</script>
</body></html>
`;
}

module.exports = { render, scenarios };
