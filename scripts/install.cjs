#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { installHost, launchReview } = require('./install-host.cjs');
const { parseOptions, runCheck, formatCheckReport } = require('./epcis.cjs');
const { scaffoldKit } = require('../lib/scaffold.cjs');
const { isWithin } = require('../lib/workspace.cjs');

const USAGE =
  'node scripts/install.cjs --host agy|claude|codex --project <directory> [--profile full|lite] [--out <subdir>] [--scaffold] [--force] [--start-agent] [--skill epcis|cbv|traceability]';

async function installAndPrepare(
  { host, project, profile = 'full', outSubdir = 'traceability', scaffold = false, force = false, startAgent = false, skill = 'traceability' },
  register = installHost,
  launch = launchReview,
) {
  if (!['agy', 'claude', 'codex'].includes(host) || !project || !['traceability', 'pg-traceability', 'epcis', 'cbv'].includes(skill)) throw new Error(USAGE);
  const root = path.resolve(__dirname, '..');
  const app = path.resolve(project);
  const selected = fs.realpathSync.native(app);
  const distribution = fs.realpathSync.native(root);
  if (isWithin(distribution, selected) || isWithin(selected, distribution)) {
    throw new Error('Keep the plugin checkout separate from the target application directory');
  }

  await register(host, { root });

  let scaffolded = null;
  if (scaffold) {
    scaffolded = scaffoldKit({ pluginRoot: root, projectDir: selected, profile, outSubdir, force });
  }

  const report = runCheck(selected, { profile: scaffold ? profile : 'auto' });

  if (startAgent) {
    await launch(host, { project: selected, skill });
  }
  return { scaffolded, report };
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const opts = parseOptions(
    argv,
    ['--host', '--project', '--profile', '--out', '--skill'],
    ['--scaffold', '--force', '--start-agent'],
  );
  const { scaffolded, report } = await installAndPrepare({
    host: opts['--host'],
    project: opts['--project'],
    profile: opts['--profile'] || 'full',
    outSubdir: opts['--out'] || 'traceability',
    scaffold: !!opts['--scaffold'],
    force: !!opts['--force'],
    startAgent: !!opts['--start-agent'],
    skill: opts['--skill'],
  });
  if (scaffolded) {
    console.log(`Scaffolded "${scaffolded.profile}" kit (${scaffolded.fileCount} files) into ${scaffolded.outDir}`);
  }
  console.log(formatCheckReport(report));
  if (!opts['--start-agent']) {
    console.log('Invoke epcis for event workflows or traceability for schema and operations review.');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { installAndPrepare, USAGE };
