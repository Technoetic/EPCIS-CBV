#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CONTROL_DEFS, CATEGORIES } = require('../lib/controls.cjs');

const ROOT = path.resolve(__dirname, '..');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function checkParity() {
  const errors = [];
  const pkg = readJson('package.json');
  const agy = readJson('plugin.json');
  const claude = readJson('.claude-plugin/plugin.json');
  const claudeMkt = readJson('.claude-plugin/marketplace.json');
  const codex = readJson('.codex-plugin/plugin.json');
  const codexMkt = readJson('.agents/plugins/marketplace.json');

  const versions = {
    'package.json': pkg.version,
    'plugin.json': agy.version,
    '.claude-plugin/plugin.json': claude.version,
    '.claude-plugin/marketplace.json': claudeMkt.plugins?.[0]?.version,
    '.codex-plugin/plugin.json': codex.version,
  };
  for (const [file, v] of Object.entries(versions)) {
    if (v !== pkg.version) errors.push(`Version drift in ${file}: expected ${pkg.version}, got ${v}`);
  }

  for (const [file, name] of [
    ['plugin.json', agy.name],
    ['.claude-plugin/plugin.json', claude.name],
    ['.codex-plugin/plugin.json', codex.name],
    ['.claude-plugin/marketplace.json', claudeMkt.plugins?.[0]?.name],
    ['.agents/plugins/marketplace.json', codexMkt.plugins?.[0]?.name],
  ]) {
    if (name !== 'pg-traceability') errors.push(`Plugin name drift in ${file}: got ${name}`);
  }

  const controlsDoc = readText('docs/controls.md');
  for (const def of CONTROL_DEFS) {
    if (!controlsDoc.includes(`\`${def.id}\``)) {
      errors.push(`docs/controls.md missing control ID ${def.id}`);
    }
  }
  for (const cat of CATEGORIES) {
    if (!controlsDoc.includes(cat.label)) {
      errors.push(`docs/controls.md missing category "${cat.label}"`);
    }
  }

  const readme = readText('README.md');
  const skill = readText('skills/pg-traceability/SKILL.md');
  if (!readme.includes(pkg.version)) errors.push(`README.md missing current version ${pkg.version}`);
  if (!readme.includes('PostgreSQL 17')) errors.push('README.md must clearly state PostgreSQL 17 target');
  if (!skill.includes('24')) errors.push('SKILL.md must reference all 24 controls');
  if (!skill.includes('pg-trace.cjs')) errors.push('SKILL.md must reference scripts/pg-trace.cjs');

  const epcis = readText('skills/epcis/SKILL.md');
  if (!epcis.startsWith('---\nname: epcis\n') || !epcis.includes('pg-trace.cjs') ||
      !readme.includes('epcis demo') || !readme.includes('docs/epcis.md')) errors.push('Missing EPCIS entry point');
  const labels = [agy.displayName, codex.interface.displayName, codexMkt.interface.displayName, claude.description,
    claudeMkt.plugins[0].description, pkg.description];
  if (labels.some(s => !s?.includes('EPCIS'))) errors.push('Missing EPCIS branding in a host manifest');
  const logo = 'assets/icon.png';
  if ([agy.logo, claude.icon, codex.interface.logo, codex.interface.composerIcon].some(p => p?.replace(/^\.\//, '') !== logo)
      || !fs.existsSync(path.join(ROOT, logo))) errors.push('Missing shared host icon');
  const releaseBadge = readText('docs/art/badge-release.svg');
  if (!releaseBadge.includes('v' + pkg.version) || !readme.includes('releases/tag/v' + pkg.version)) {
    errors.push('Release badge and README release URL must match the manifests');
  }
  const checks = readText('scripts/verify-postgres.cjs') + '\n' + readText('scripts/verify-scenarios.cjs') + '\n' + readText('scripts/verify-epcis.cjs');
  const ids = [...checks.matchAll(/checks\.push\('((?:full|lite)\.\d+)_/g)].map(m => m[1]);
  const full = ids.filter(id => id.startsWith('full.')).length;
  const lite = ids.length - full;
  if (new Set(ids).size !== ids.length || !full || !lite) errors.push('Missing or duplicate scenario IDs');
  const ci = readText('.github/workflows/verify.yml');
  const kpi = readText('docs/art/kpi-overview.svg');
  if (!ci.includes(`Full ${full} + Lite ${lite}`) || !ci.includes('--integration-python') || !ci.includes('--upgrade-test')
      || !kpi.includes(`>${ids.length}</text>`) || !kpi.includes(`Full ${full} + Lite ${lite}`)
      || !readme.includes(`확장 ${ids.length}건`) || !readme.includes(`PG 17 CI ${ids.length}개`)
      || !skill.includes(`for ${ids.length} checks`) || !readme.includes(`Full ${full}건 + Lite ${lite}건`)) {
    errors.push('CI, README or KPI differs from the extended PostgreSQL scenario counts');
  }
  for (const file of ['docs/epcis.md', 'docs/upgrade-0.2.md', 'kits/full/install.sql', 'kits/full/epcis/cli.cjs',
    'kits/full/migrations/from_0_1_0.sql', 'kits/full/migrations/from_0_2_0.sql']) {
    if (!fs.existsSync(path.join(ROOT, file))) errors.push('Missing documented path: ' + file);
  }

  // Verify every relative docs/art asset referenced in README exists and SVGs contain zero script/foreignObject
  for (const m of readme.matchAll(/(?:src|srcset)="([^"]+)"/g)) {
    const rel = m[1];
    if (rel.startsWith('http://') || rel.startsWith('https://')) continue;
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) {
      errors.push(`README.md references missing asset: ${rel}`);
    } else if (rel.endsWith('.svg')) {
      const svg = fs.readFileSync(full, 'utf8');
      if (/<script\b|<foreignObject\b/i.test(svg)) {
        errors.push(`Unsafe SVG tag detected in ${rel}`);
      }
    }
  }

  return {
    schema: 'pg-traceability/doc-parity/v1',
    ok: errors.length === 0,
    version: pkg.version,
    controls: CONTROL_DEFS.length,
    categories: CATEGORIES.length,
    errors,
  };
}

if (require.main === module) {
  const report = checkParity();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(`Doc-code parity OK (v${report.version}, ${report.controls} controls, ${report.categories} categories)`);
  } else {
    console.error('Doc-code parity FAILED:\n' + report.errors.map((e) => `  - ${e}`).join('\n'));
  }
  if (!report.ok) process.exitCode = 1;
}

module.exports = { checkParity };
