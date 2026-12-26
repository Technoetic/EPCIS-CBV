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

// Every live PostgreSQL check that is written down, as its full name.
function writtenChecks() {
  const source = fs.readdirSync(path.join(ROOT, 'scripts')).filter(name => /^verify-.*\.cjs$/.test(name))
    .map(name => readText('scripts/' + name)).join('\n');
  return [...source.matchAll(/checks\.push\('((?:full|lite)\.\d+_[^']*)'/g)].map(m => m[1]);
}

// A check that quietly stopped running must not leave the live job green.
function compareLive(report, written = writtenChecks()) {
  const ran = (report.profiles || []).flatMap(profile => profile.checks);
  return {
    written: written.length,
    ran: ran.length,
    notRun: written.filter(name => !ran.includes(name)),
    unknown: ran.filter((name, i) => !written.includes(name) || ran.indexOf(name) !== i),
  };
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
    ['package.json', pkg.name],
    ['plugin.json', agy.name],
    ['.claude-plugin/plugin.json', claude.name],
    ['.codex-plugin/plugin.json', codex.name],
    ['.claude-plugin/marketplace.json', claudeMkt.plugins?.[0]?.name],
    ['.agents/plugins/marketplace.json', codexMkt.plugins?.[0]?.name],
  ]) {
    if (name !== 'epcis') errors.push(`Plugin name drift in ${file}: got ${name}`);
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
  const skill = readText('skills/traceability/SKILL.md');
  if (!readme.includes(pkg.version)) errors.push(`README.md missing current version ${pkg.version}`);
  if (!readme.includes('PostgreSQL 17')) errors.push('README.md must clearly state PostgreSQL 17 target');
  if (!skill.includes('24')) errors.push('SKILL.md must reference all 24 controls');
  if (!skill.includes('epcis.cjs')) errors.push('SKILL.md must reference scripts/epcis.cjs');

  const epcis = readText('skills/epcis/SKILL.md');
  if (!epcis.startsWith('---\nname: epcis\n') || !epcis.includes('epcis.cjs') ||
      !readme.includes('node scripts/epcis.cjs demo') || !readme.includes('docs/epcis.md')) errors.push('Missing EPCIS entry point');
  const labels = [agy.displayName, codex.interface.displayName, codexMkt.interface.displayName, claude.description,
    claudeMkt.plugins[0].description, pkg.description];
  const title = 'EPCIS & CBV';
  if (labels.some(s => !s?.startsWith(title))) errors.push('Missing EPCIS & CBV branding in a host manifest');
  if ([agy, claude, claudeMkt, claudeMkt.plugins[0], codex].some(item => item.description !== pkg.description)) {
    errors.push('The shared description has diverged');
  }
  const cbv = readText('skills/cbv/SKILL.md');
  const catalog = require('../kits/full/epcis/cbv/catalog.cjs').summary();
  if (!cbv.startsWith('---\nname: cbv\n') || !readme.includes('node scripts/epcis.cjs cbv demo')
      || !readme.includes('docs/cbv.md') || !readme.includes('어휘 ' + catalog.total + '개')
      || !readme.includes('epcis-cbv-v' + pkg.version + '.html') ||
      [epcis, cbv, skill].some(s => !s.includes('# ' + title + '\n'))) errors.push('CBV entry point or skill drift');
  const repoPath = 'Technoetic/EPCIS-CBV';
  const repo = 'https://github.com/' + repoPath;
  if ([agy.displayName, codex.interface.displayName, codexMkt.interface.displayName].some(label => label !== title) ||
      !readme.startsWith('# ' + title + '\n') || !readText('docs/art/hero.svg').includes('>EPCIS &amp; CBV</text>')) {
    errors.push('Expected the exact EPCIS & CBV display name');
  }
  if ([agy, claude, codex].some(host => host.repository !== repo || host.homepage !== repo)) {
    errors.push('Plugin repository or homepage drift');
  }
  const migration = readText('docs/rename.md');
  const clone = `git clone --branch v${pkg.version} ${repo}.git\ncd ${path.posix.basename(repoPath)}`;
  const steps = readme.replace(/\r\n/g, '\n').match(/^git clone .+\n.*$/gm) || [];
  if (!steps.length || steps.some(step => step !== clone) ||
      !migration.includes('git remote set-url origin ' + repo + '.git')) {
    errors.push('Clone directory or origin URL differs from the GitHub repository');
  }
  for (const doc of [readme, migration]) {
    if (!doc.includes(`codex plugin marketplace add ${repoPath}@v${pkg.version}`) ||
        !doc.includes('claude plugin marketplace add ' + repoPath)) {
      errors.push('Marketplace source differs from the GitHub repository');
    }
  }
  if ([codexMkt, claudeMkt].some(market => market.name !== 'epcis-local' || market.plugins.length !== 1)
      || require('./install-host.cjs').selector !== 'epcis@epcis-local') {
    errors.push('Marketplace and installer must select epcis@epcis-local');
  }
  if (pkg.bin?.epcis !== 'scripts/epcis.cjs' || pkg.scripts?.epcis !== 'node scripts/epcis.cjs'
      || !skill.startsWith('---\nname: traceability\n') || !readme.includes('docs/rename.md')) {
    errors.push('CLI, skill or migration guide drift');
  }
  for (const rel of ['assets/icon.svg', 'docs/art/kpi-overview.svg']) {
    if (!readText(rel).includes('<title>EPCIS &amp; CBV</title>')) errors.push('Check product title in ' + rel);
  }
  const logo = 'assets/icon.png';
  if ([agy.logo, claude.icon, codex.interface.logo, codex.interface.composerIcon].some(p => p?.replace(/^\.\//, '') !== logo)
      || !fs.existsSync(path.join(ROOT, logo))) errors.push('Missing shared host icon');
  const releaseBadge = readText('docs/art/badge-release.svg');
  if (!releaseBadge.includes('v' + pkg.version) || !readme.includes(repo + '/releases/tag/v' + pkg.version)) {
    errors.push('Release badge and README release URL must match the manifests');
  }
  const ids = writtenChecks().map(name => name.split('_')[0]);
  const full = ids.filter(id => id.startsWith('full.')).length;
  const lite = ids.length - full;
  if (new Set(ids).size !== ids.length || !full || !lite) errors.push('Missing or duplicate scenario IDs');
  const ci = readText('.github/workflows/verify.yml');
  const kpi = readText('docs/art/kpi-overview.svg');
  const pgGuide = readText('docs/pg17-adaptation.md');
  if (!pgGuide.includes('Full ' + full + '건과 Lite ' + lite + '건')) errors.push('Live checks changed in the PG guide');
  if (!ci.includes(`Full ${full} + Lite ${lite}`) || !ci.includes('--integration-python') || !ci.includes('--upgrade-test')
      || !kpi.includes(`>${ids.length}</text>`) || !kpi.includes(`Full ${full} + Lite ${lite}`)
      || !readme.includes(`확장 ${ids.length}건`) || !readme.includes(`PG 17 CI ${ids.length}개`)
      || !skill.includes(`for ${ids.length} checks`) || !readme.includes(`Full ${full}건 + Lite ${lite}건`)) {
    errors.push('CI, README or KPI differs from the extended PostgreSQL scenario counts');
  }
  for (const file of ['scripts/epcis.cjs', 'scripts/pg-trace.cjs', 'docs/rename.md', 'docs/cbv.md', 'docs/epcis.md',
    'kits/full/epcis/cbv/terms.json', 'kits/full/examples/cbv/mapping.json', 'kits/full/examples/cbv/entity.jsonld', 'docs/upgrade-0.2.md', 'kits/full/install.sql', 'kits/full/epcis/cli.cjs',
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

if (require.main === module && process.argv[2] === '--live') {
  // Run after verify-postgres.cjs --profile both --integration-python --upgrade-test --json.
  const live = compareLive(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));
  const complete = live.written > 0 && !live.notRun.length && !live.unknown.length;
  console.log(`Live PostgreSQL checks: ${live.ran} ran, ${live.written} are written`);
  for (const name of live.notRun) console.error('  - written but did not run: ' + name);
  for (const name of live.unknown) console.error('  - ran twice or is not written: ' + name);
  if (!complete) process.exitCode = 1;
} else if (require.main === module) {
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

module.exports = { checkParity, writtenChecks, compareLive };
