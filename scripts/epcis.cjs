#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { scanWorkspace } = require('../lib/workspace.cjs');
const { evaluateControls } = require('../lib/controls.cjs');
const { scaffoldKit } = require('../lib/scaffold.cjs');
const { estimateCapacity } = require('../lib/capacity.cjs');

const PLUGIN_ROOT = path.resolve(__dirname, '..');

const USAGE = [
  'EPCIS & CBV — GS1 EPCIS 2.0 events, CBV 2.0 vocabulary and PostgreSQL 17 traceability',
  '',
  'Use epcis <command> or node scripts/epcis.cjs <command> from the checkout.',
  '  epcis --version',
  'Commands:',
  '  epcis cbv list|lookup|validate|normalize|party|demo [--help]',
  '  epcis demo|validate|hash|query|trace|capture|serve [--help]',
  '  epcis dl translate|validate|schemes [--help]',
  '  epcis fold --file document.json ... [--at instant] [--as-of-record-time instant]',
  '  epcis dte wrap|verify|secret|mask|prove [--help]',
  '  epcis contracts --help    recall scope, judgments, receipts, signatures, units and analysis',
  '  epcis check    --project <dir> [--profile auto|full|lite] [--json] [--fail-on-finding]',
  '                 exit code 0 everything was checked, 3 not everything; with --fail-on-finding 2 for findings',
  '  epcis scaffold --project <dir> --profile full|lite [--out <subdir>] [--force] [--json]',
  '  epcis capacity [--lines 10] [--rate 1] [--hours 24] [--days 300] [--ops 8] [--parts 5] [--tests 4]',
  '                 [--hot-years 2] [--years 15] [--disk-tb 7.68] [--telemetry-devices 0] [--json]',
].join('\n');

function parseOptions(argv, valueFlags = [], boolFlags = []) {
  const opts = {};
  const valueSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolSet.has(arg)) {
      opts[arg] = true;
    } else if (valueSet.has(arg)) {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      opts[arg] = argv[++i];
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function runCheck(projectDir, { profile = 'auto' } = {}) {
  const ws = scanWorkspace(projectDir);
  return evaluateControls(ws, { profile });
}

function verdictLine(report) {
  const { summary } = report;
  const count = summary.totalFindings + summary.unicodeFindings;
  if (report.verdict === 'fail') return `Verdict: FAIL. ${count} finding(s) to fix${report.incompleteReasons.length ? ', and not everything could be checked' : ''}.`;
  if (report.verdict === 'incomplete') return 'Verdict: INCOMPLETE. Nothing wrong was found in what could be read, but that is not a pass.';
  if (summary.notChecked) return `Verdict: PASS. Nothing wrong was found, but ${summary.notChecked} control(s) could not be judged. None of them is a blocking one.`;
  return 'Verdict: PASS. Everything this check looks at was read, and nothing wrong was found.';
}

function formatCheckReport(report) {
  const { summary } = report;
  const kinds = summary.filesScanned === 1 ? '1 file' : `${summary.filesScanned} files`;
  const lines = [
    verdictLine(report),
    `Read ${kinds} (SQL, settings, Python, JavaScript/TypeScript), ${summary.filesSkipped} could not be read. No database was asked. The rules were written for the kits of this plugin; other projects get only part of them.`,
    ...report.incompleteReasons.map((reason) => `  not checked: ${reason}`),
    '',
    `EPCIS & CBV check (PostgreSQL ${report.targetPgMajor}) — profile: ${report.detectedProfile}`,
    `Root: ${report.root}`,
    `Controls: ${summary.passed} pass, ${summary.failed} fail, ${summary.notChecked} not checked, ${summary.notApplicable} n/a | Findings: ${summary.totalFindings} (blocking: ${summary.blockingFindings})`,
  ];
  if (report.unicodeFindings.length) {
    lines.push(`WARNING: ${report.unicodeFindings.length} hidden Unicode control character(s) found!`);
    for (const f of report.unicodeFindings.slice(0, 20)) lines.push(`         -> ${f.file}:${f.line} — ${f.message || f.codePoint || 'hidden character'}`);
  }
  for (const c of report.controls) {
    if (c.status === 'not_applicable') continue;
    const tag = { pass: 'PASS', fail: 'FAIL', not_checked: 'NOT CHECKED' }[c.status];
    lines.push(`  [${tag}] ${c.id} (${c.severity}) ${c.title}`);
    for (const f of c.findings) lines.push(`         -> ${f.file}:${f.line} — ${f.message}`);
    if (c.status !== 'not_checked' && !c.notChecked.length) continue;
    for (const u of c.notChecked) lines.push(`         ?  ${u.file ? `${u.file}${u.line ? `:${u.line}` : ''} — ` : ''}${u.reason}`);
    if (!c.notChecked.length) lines.push(`         ?  ${c.reason}`);
  }
  const absent = report.controls.filter((c) => c.status === 'not_applicable');
  if (absent.length) {
    lines.push('Nothing to check for:');
    for (const c of absent) lines.push(`  [N/A] ${c.id} ${c.reason}`);
  }
  if (report.skipped.length) {
    lines.push('Files not read:');
    for (const s of report.skipped) lines.push(`  ${s.file} (${s.reason})${s.hint ? ` — ${s.hint}` : ''}`);
    if (summary.filesSkipped > report.skipped.length) lines.push(`  and ${summary.filesSkipped - report.skipped.length} more`);
  }
  if (report.notOpened.length) {
    lines.push('Left alone on purpose:');
    for (const s of report.notOpened.slice(0, 20)) lines.push(`  ${s.path} (${s.why})`);
    if (report.notOpenedCount > 20) lines.push(`  and ${report.notOpenedCount - 20} more`);
  }
  if (report.notJudged.length) {
    lines.push('Files taken for tests, examples or SQLite, so not judged:');
    for (const f of report.notJudged.slice(0, 50)) lines.push(`  ${f}`);
    if (report.notJudged.length > 50) lines.push(`  and ${report.notJudged.length - 50} more (--json lists all)`);
  }
  if (report.notApplied.length) lines.push(`Read, but not counted as part of the installed schema: ${report.notApplied.map((f) => f.file || f).join(', ')}`);
  return lines.join('\n');
}

// 2: findings, only when asked for. 3: something could not be checked, whether or
// not something else was found. 0: everything was checked.
function checkExitCode(report, failOnFinding) {
  if (failOnFinding && report.verdict === 'fail') return 2;
  return report.incompleteReasons.length ? 3 : 0;
}

function formatCapacity(cap) {
  const a = cap.assumptions;
  const { range } = cap.hotTier;
  const rows = Object.entries(a.rowBytes).map(([name, b]) => `${name} ${b.heap}+${b.index}`).join(', ');
  const lines = [
    `PostgreSQL 17 Traceability Capacity Estimate (${a.lines} lines x ${a.ratePerLineSec} EA/s = ${a.unitsPerDay.toLocaleString('en-US')} EA/day)`,
    'This is a rough estimate. Row sizes are assumptions, so measure your own tables before you buy disks.',
    `Daily core data:   ${cap.daily.totalGib} GiB/day (${cap.daily.totalGb} GB/day) [Heap ${cap.daily.heapGib} GiB + Index ${cap.daily.indexGib} GiB, idx/heap ${cap.daily.indexToHeapRatio}x]`,
    `Annual core data:  ${cap.yearly.totalTib} TiB/yr (${cap.yearly.totalTb} TB/yr) | Unpartitioned tables: ${cap.yearly.unpartitionedTib} TiB/yr (receipts: ${cap.yearly.receiptsTib} TiB/yr)`,
    `${a.retentionYears}-year raw total: ${cap.retention.rawUncompressedTib} TiB (${cap.retention.rawUncompressedTb} TB) | Cold heap-only compressed (${a.coldCompressionRatio}x): ${cap.retention.coldHeapOnlyCompressedTib} TiB`,
    `Hot NVMe (${a.diskDecimalTb} TB = ${a.diskBinaryTib} TiB): ${a.hotYears}-yr window = ${range.windowTotalTib[0]} to ${range.windowTotalTib[1]} TiB -> headroom ${range.headroomPct[0]}% to ${range.headroomPct[1]}%${cap.hotTier.telemetryTib ? ` with ${cap.hotTier.telemetryTib} TiB telemetry` : ''}`,
    `Unpartitioned growth horizon: Year-${a.retentionYears} Hot = ${cap.hotTier.year15HotWithUnpartitionedTib} TiB or more${cap.hotTier.telemetryTib ? ' with telemetry' : ''} (volume full between year ${range.yearsUntilHotVolumeFull[0]} and ${range.yearsUntilHotVolumeFull[1]})`,
    `Row bytes (table+index): ${rows}`,
    `  Source: ${a.rowSizeSource}. The worse end of each range is ${a.growthFactor}x, an assumption for bloat and longer codes.`,
    'Not included: audit ledger, EPCIS events, quarantine, WAL, backups and replicas.',
  ];
  if (cap.hotTier.warning) lines.push(`WARNING: ${cap.hotTier.warning}`);
  return lines.join('\n');
}

const CAPACITY_OPTIONS = Object.freeze({
  '--lines': 'lines', '--rate': 'ratePerLineSec', '--hours': 'hoursPerDay', '--days': 'daysPerYear',
  '--ops': 'opsPerUnit', '--parts': 'partsPerUnit', '--tests': 'testsPerUnit', '--hot-years': 'hotYears',
  '--years': 'retentionYears', '--disk-tb': 'diskDecimalTb', '--telemetry-devices': 'telemetryDevices',
});

function capacityInput(opts) {
  const input = {};
  for (const [option, key] of Object.entries(CAPACITY_OPTIONS)) {
    if (opts[option] === undefined) continue;
    // Number() would take "", " 5", "0x10" and "1e3" as well.
    if (!/^\d+(?:\.\d+)?$/.test(opts[option])) throw new Error(`${option} needs a number such as 10 or 7.68 (got "${opts[option]}")`);
    input[key] = Number(opts[option]);
  }
  return input;
}

function main(argv) {
  if (argv.length === 1 && ['-v', '--version'].includes(argv[0])) {
    console.log('EPCIS & CBV v' + require('../package.json').version);
    return;
  }
  const events = require('../kits/full/epcis/cli.cjs');
  if (events.commands.includes(argv[0])) return events.run(argv).catch(events.report);
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const [cmd, ...rest] = argv;
  if (cmd === 'check') {
    const opts = parseOptions(rest, ['--project', '--profile'], ['--json', '--fail-on-finding']);
    if (!opts['--project']) throw new Error('Missing required option: --project <dir>');
    const report = runCheck(opts['--project'], { profile: opts['--profile'] || 'auto' });
    console.log(opts['--json'] ? JSON.stringify(report, null, 2) : formatCheckReport(report));
    process.exitCode = checkExitCode(report, !!opts['--fail-on-finding']);
    return;
  }
  if (cmd === 'scaffold') {
    const opts = parseOptions(rest, ['--project', '--profile', '--out'], ['--force', '--json']);
    if (!opts['--project']) throw new Error('Missing required option: --project <dir>');
    const profile = opts['--profile'] || 'full';
    const result = scaffoldKit({
      pluginRoot: PLUGIN_ROOT,
      projectDir: opts['--project'],
      profile,
      outSubdir: opts['--out'] || 'traceability',
      force: !!opts['--force'],
    });
    const postCheck = runCheck(result.outDir, { profile });
    const out = { ...result, postCheckVerdict: postCheck.verdict, postCheckSummary: postCheck.summary };
    console.log(
      opts['--json']
        ? JSON.stringify(out, null, 2)
        : `Scaffolded PG 17 "${profile}" kit (${result.fileCount} files) into ${result.outDir}\nStart with README.md in that folder.\n${result.previousManifestPath ? `The file list of the earlier run is kept in ${result.previousManifestPath}\n` : ''}Post-scaffold audit: ${postCheck.verdict} (${postCheck.summary.passed} pass, ${postCheck.summary.failed} fail, ${postCheck.summary.notChecked} not checked, ${postCheck.summary.totalFindings} findings)`,
    );
    process.exitCode = checkExitCode(postCheck, true);
    return;
  }
  if (cmd === 'capacity') {
    const opts = parseOptions(rest, Object.keys(CAPACITY_OPTIONS), ['--json']);
    let cap;
    try {
      cap = estimateCapacity(capacityInput(opts));
    } catch (err) {
      // Name the option the user typed, not the field behind it.
      const field = /parameter (\w+)/.exec(err.message)?.[1];
      const option = Object.keys(CAPACITY_OPTIONS).find((k) => CAPACITY_OPTIONS[k] === field);
      throw option ? new Error(err.message.replace(`parameter ${field}`, `option ${option}`)) : err;
    }
    console.log(opts['--json'] ? JSON.stringify(cap, null, 2) : formatCapacity(cap));
    return;
  }
  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

function run(argv) {
  try {
    return main(argv);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) run(process.argv.slice(2));

module.exports = {
  run,
  USAGE,
  parseOptions,
  runCheck,
  checkExitCode,
  formatCheckReport,
  formatCapacity,
};
