'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const selector = 'epcis@epcis-local';
const skillNames = {
  agy: 'Use the traceability skill in the installed EPCIS & CBV plugin.',
  claude: '/epcis:traceability',
  codex: '$epcis:traceability',
};

const reviewRequest = [
  'Review all 24 PostgreSQL 17 manufacturing traceability controls in the current directory.',
  'Confirm whether this workspace uses the Full (14 core tables, ISA-95/IATF/Part 11) or Lite (3-table) profile,',
  'verify PG 17 compatibility, RLS, hash-chain audit integrity, partitioning, edge Store-and-Forward, and HA/backup configs,',
  'and report findings with evidence and open operational decisions.',
].join(' ');

function nativeProgram(host) {
  const windows = process.platform === 'win32';
  const executable = windows ? host + '.exe' : host;
  const directories = (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute);
  if (host === 'agy') directories.push(path.join(os.homedir(), '.gemini', 'bin'));
  if (host === 'claude') directories.push(path.join(os.homedir(), '.local', 'bin'));

  for (const dir of directories) {
    const binary = path.join(dir, executable);
    if (fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) return [binary];
    if (windows && host === 'codex') {
      const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) return [process.execPath, entry];
    }
  }
  throw new Error(
    `Host CLI ${host} was not found. Install it and make its executable available on PATH.`,
  );
}

function runNative(host, args, { cwd } = {}) {
  const [binary, ...prefix] = nativeProgram(host);
  const result = spawnSync(binary, [...prefix, ...args], {
    cwd,
    stdio: 'inherit',
    windowsHide: true,
    shell: false,
  });
  if (result.error) throw result.error;
  const operation = cwd ? 'interactive session' : args.slice(0, 2).join(' ');
  if (result.status !== 0) {
    throw new Error(`${host} ${operation} failed (${result.signal || result.status}).`);
  }
}

async function installHost(host, { root, run = runNative }) {
  if (!['agy', 'claude', 'codex'].includes(host)) throw new Error(`Unsupported plugin host: ${host}`);
  if (!path.isAbsolute(root)) throw new Error('Plugin distribution root must be an absolute path.');
  const source = fs.realpathSync.native(root);
  if (host === 'agy') {
    await run(host, ['plugin', 'install', source]);
    return;
  }
  await run(host, ['plugin', 'marketplace', 'add', source]);
  await run(host, ['plugin', host === 'claude' ? 'install' : 'add', selector]);
}

const epcisSkills = {
  agy: 'Use the epcis skill in the installed EPCIS & CBV plugin.',
  claude: '/epcis:epcis',
  codex: '$epcis:epcis',
};

const cbvSkills = {
  agy: 'Use the cbv skill in the installed EPCIS & CBV plugin.',
  claude: '/epcis:cbv',
  codex: '$epcis:cbv',
};

async function launchReview(host, { project, skill = 'traceability', run = runNative }) {
  if (!Object.hasOwn(skillNames, host)) throw new Error(`Unsupported plugin host: ${host}`);
  if (typeof project !== 'string' || !path.isAbsolute(project)) {
    throw new Error('Application directory must be an absolute path.');
  }
  const cwd = fs.realpathSync.native(project);
  if (!fs.statSync(cwd).isDirectory()) throw new Error('Application path must be a directory.');
  const args = [];
  if (host === 'agy') args.push('--prompt-interactive');
  if (host === 'codex') args.push('--cd', cwd);
  if (!['traceability', 'pg-traceability', 'epcis', 'cbv'].includes(skill)) throw new Error('Unknown plugin skill');
  if (skill === 'cbv') {
    args.push(cbvSkills[host] + ' Run the bundled offline CBV demo. Explain which findings differ between sending and receiving.');
  } else if (skill === 'epcis') {
    args.push(epcisSkills[host] + ' Run the bundled offline R7 demo. Explain the shipment and correction evidence. Do not connect to a database.');
  } else args.push(skillNames[host] + ' ' + reviewRequest);
  await run(host, args, { cwd });
}

module.exports = { installHost, launchReview, selector, skillNames };
