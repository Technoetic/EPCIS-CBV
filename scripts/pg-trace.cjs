#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { scanWorkspace } = require('../lib/workspace.cjs');
const { evaluateControls } = require('../lib/controls.cjs');
const { scaffoldKit } = require('../lib/scaffold.cjs');
const { estimateCapacity } = require('../lib/capacity.cjs');

const PLUGIN_ROOT = path.resolve(__dirname, '..');

const USAGE = [
  'pg-traceability — EPCIS 2.0 and PostgreSQL 17 Manufacturing Traceability CLI',
  '',
  'Commands:',
  '  node scripts/pg-trace.cjs epcis    demo|validate|hash|query|trace|capture|serve [--help]',
  '  node scripts/pg-trace.cjs check    --project <dir> [--profile auto|full|lite] [--json] [--fail-on-finding]',
  '  node scripts/pg-trace.cjs scaffold --project <dir> --profile full|lite [--out <subdir>] [--force] [--json]',
  '  node scripts/pg-trace.cjs capacity [--lines 10] [--rate 1] [--days 300] [--years 15] [--disk-tb 7.68] [--telemetry-devices 0] [--json]',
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

function formatCheckReport(report) {
  const lines = [
    `pg-traceability check (PostgreSQL ${report.targetPgMajor}) — profile: ${report.detectedProfile}`,
    `Root: ${report.root}`,
    `Files scanned: ${report.summary.filesScanned} (skipped: ${report.summary.filesSkipped}) | Controls: ${report.summary.passed} pass, ${report.summary.failed} fail, ${report.summary.notApplicable} n/a | Findings: ${report.summary.totalFindings} (blocking: ${report.summary.blockingFindings})`,
  ];
  if (report.unicodeFindings.length) {
    lines.push(`WARNING: ${report.unicodeFindings.length} hidden Unicode control character(s) found!`);
  }
  for (const c of report.controls) {
    if (c.status === 'not_applicable') continue;
    const tag = c.status === 'pass' ? 'PASS' : 'FAIL';
    lines.push(`  [${tag}] ${c.id} (${c.severity}) ${c.title}`);
    for (const f of c.findings) {
      lines.push(`         -> ${f.file}:${f.line} — ${f.message}`);
    }
  }
  return lines.join('\n');
}

function formatCapacity(cap) {
  const lines = [
    `PostgreSQL 17 Traceability Capacity Estimate (${cap.assumptions.lines} lines x ${cap.assumptions.ratePerLineSec} EA/s = ${cap.assumptions.unitsPerDay.toLocaleString('en-US')} EA/day)`,
    `Daily core data:   ${cap.daily.totalGib} GiB/day (${cap.daily.totalGb} GB/day) [Heap ${cap.daily.heapGib} GiB + Index ${cap.daily.indexGib} GiB, idx/heap ${cap.daily.indexToHeapRatio}x]`,
    `Annual core data:  ${cap.yearly.totalTib} TiB/yr (${cap.yearly.totalTb} TB/yr) | Unpartitioned tables: ${cap.yearly.unpartitionedTib} TiB/yr (receipts: ${cap.yearly.receiptsTib} TiB/yr)`,
    `${cap.assumptions.retentionYears}-year raw total: ${cap.retention.rawUncompressedTib} TiB (${cap.retention.rawUncompressedTb} TB) | Cold heap-only compressed (${cap.assumptions.coldCompressionRatio}x): ${cap.retention.coldHeapOnlyCompressedTib} TiB`,
    `Hot NVMe (${cap.assumptions.diskDecimalTb} TB = ${cap.assumptions.diskBinaryTib} TiB): ${cap.assumptions.hotYears}-yr window = ${cap.hotTier.windowTotalTib} TiB -> True headroom ${cap.hotTier.trueHeadroomPct}%`,
    `Unpartitioned growth horizon: Year-${cap.assumptions.retentionYears} Hot = ${cap.hotTier.year15HotWithUnpartitionedTib} TiB (exceeds volume ~year ${cap.hotTier.yearsUntilHotVolumeFull})`,
  ];
  if (cap.hotTier.warning) lines.push(`WARNING: ${cap.hotTier.warning}`);
  return lines.join('\n');
}

function main(argv) {
  if (argv[0] === 'epcis') {
    const epcis = require('../kits/full/epcis/cli.cjs');
    return epcis.run(argv.slice(1)).catch(epcis.report);
  }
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
    if (opts['--fail-on-finding'] && (report.summary.totalFindings > 0 || report.summary.unicodeFindings > 0)) {
      process.exitCode = 2;
    }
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
    const out = { ...result, postCheckSummary: postCheck.summary };
    console.log(
      opts['--json']
        ? JSON.stringify(out, null, 2)
        : `Scaffolded PG 17 "${profile}" kit (${result.fileCount} files) into ${result.outDir}\nPost-scaffold audit: ${postCheck.summary.passed} pass, ${postCheck.summary.failed} fail, ${postCheck.summary.totalFindings} findings`,
    );
    if (postCheck.summary.totalFindings > 0) process.exitCode = 2;
    return;
  }
  if (cmd === 'capacity') {
    const opts = parseOptions(
      rest,
      ['--lines', '--rate', '--hours', '--days', '--ops', '--parts', '--tests', '--hot-years', '--years', '--disk-tb', '--telemetry-devices'],
      ['--json'],
    );
    const num = (k) => (opts[k] !== undefined ? Number(opts[k]) : undefined);
    const input = {};
    if (num('--lines') !== undefined) input.lines = num('--lines');
    if (num('--rate') !== undefined) input.ratePerLineSec = num('--rate');
    if (num('--hours') !== undefined) input.hoursPerDay = num('--hours');
    if (num('--days') !== undefined) input.daysPerYear = num('--days');
    if (num('--ops') !== undefined) input.opsPerUnit = num('--ops');
    if (num('--parts') !== undefined) input.partsPerUnit = num('--parts');
    if (num('--tests') !== undefined) input.testsPerUnit = num('--tests');
    if (num('--hot-years') !== undefined) input.hotYears = num('--hot-years');
    if (num('--years') !== undefined) input.retentionYears = num('--years');
    if (num('--disk-tb') !== undefined) input.diskDecimalTb = num('--disk-tb');
    if (num('--telemetry-devices') !== undefined) input.telemetryDevices = num('--telemetry-devices');
    const cap = estimateCapacity(input);
    console.log(opts['--json'] ? JSON.stringify(cap, null, 2) : formatCapacity(cap));
    return;
  }
  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  USAGE,
  parseOptions,
  runCheck,
  formatCheckReport,
  formatCapacity,
};
