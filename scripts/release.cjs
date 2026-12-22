#!/usr/bin/env node
'use strict';

// Used by .github/workflows/release.yml. See docs/releasing.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { checkParity } = require('./check-doc-parity.cjs');

const ROOT = path.resolve(__dirname, '..');
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };
const TYPES = { '.zip': 'application/zip', '.html': 'text/html; charset=utf-8', '.json': 'application/json' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (args, cwd = ROOT) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function describe(version, body) {
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) throw new Error(`Unsupported release version: ${version}`);
  return { version, tag: `v${version}`, title: `EPCIS & CBV v${version}`, body };
}

function readRelease() {
  const parity = checkParity();
  if (!parity.ok) throw new Error('Manifest or doc drift: ' + parity.errors.join('; '));
  const notes = `docs/releases/v${parity.version}.md`;
  const file = path.join(ROOT, notes);
  if (!fs.existsSync(file)) throw new Error(`Missing release notes: ${notes}`);
  return describe(parity.version, fs.readFileSync(file, 'utf8'));
}

const assetNames = v => [`epcis-${v}.zip`, `epcis-cbv-v${v}.html`, `epcis-r7-v${v}.html`, `sensor-benchmark-v${v}.json`, 'SHA256SUMS'];

// The recipe of v0.10.0 and v0.11.0. git archive writes local time into the ZIP, so the zone is fixed.
function build(root, version, out) {
  const [zip, cbv, r7, sensor, sums] = assetNames(version);
  const at = name => path.join(out, name);
  const run = (command, args) => execFileSync(command, args,
    { cwd: root, env: { ...process.env, TZ: 'UTC0' }, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] });
  fs.mkdirSync(out, { recursive: true });
  run('git', ['archive', '--format=zip', `--prefix=epcis-${version}/`, '-o', at(zip), 'HEAD']);
  run(process.execPath, ['scripts/epcis.cjs', 'cbv', 'demo', '--out', at(cbv)]);
  run(process.execPath, ['scripts/epcis.cjs', 'demo', '--out', at(r7)]);
  fs.writeFileSync(at(sensor), run(process.execPath, ['scripts/benchmark-sensor.cjs']));
  fs.writeFileSync(at(sums), [zip, cbv, r7, sensor].map(name => `${sha256(fs.readFileSync(at(name)))}  ${name}\n`).join(''));
}

const readAssets = (dir, version) => assetNames(version).map(name => ({ name, bytes: fs.readFileSync(path.join(dir, name)) }));

function github({ token, repo, api = 'https://api.github.com', fetch = globalThis.fetch, pause = 2000 }) {
  // GET, PATCH and DELETE can be repeated safely. A POST that fails is left to the next run.
  return async function call(method, url, { json, bytes, type, raw, allow404 } = {}) {
    const headers = { Accept: raw ? 'application/octet-stream' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'epcis-release' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (json || bytes) headers['Content-Type'] = type || 'application/json';
    for (let attempt = 1; ; attempt++) {
      let error;
      try {
        const res = await fetch(url.startsWith('https://') ? url : `${api}/repos/${repo}${url}`,
          { method, headers, body: bytes || (json && JSON.stringify(json)), signal: AbortSignal.timeout(120000) });
        if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.status === 204 ? null : await res.json();
        if (res.status === 404 && allow404) return null;
        error = new Error(`${method} ${url} returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        error.final = res.status < 500 && res.status !== 429;
      } catch (cause) {
        error = new Error(`${method} ${url} failed: ${cause.message}`);
      }
      if (error.final || method === 'POST' || attempt === 4) throw error;
      await sleep(pause * attempt);
    }
  };
}

async function readTag(call, tag) {
  const ref = await call('GET', `/git/ref/tags/${tag}`, { allow404: true });
  if (!ref) return null;
  if (ref.object.type !== 'tag') return { id: ref.object.sha, commit: ref.object.sha };
  const { object, message, tagger } = await call('GET', `/git/tags/${ref.object.sha}`);
  return { id: ref.object.sha, commit: object.sha, message: message.trim(), tagger: tagger.name };
}

// published: nothing to do. absent: a new version. resume: an earlier run stopped between the tag and publishing.
async function inspect(call, release, commit) {
  if (await call('GET', `/releases/tags/${release.tag}`, { allow404: true })) return 'published';
  const tag = await readTag(call, release.tag);
  if (!tag) return 'absent';
  if (tag.commit === commit && tag.message === release.title && tag.tagger === BOT.name) return 'resume';
  throw new Error(`Tag ${release.tag} exists on ${tag.commit} without a published release, and this run did not make it. ` +
    'Re-run the release run of that commit, or publish or remove the tag by hand.');
}

async function requireChecks(call, commit, { wait = 40 * 60000, pause = 15000, log = console.log } = {}) {
  for (const end = Date.now() + wait; ; await sleep(pause)) {
    const { workflow_runs: runs } = await call('GET',
      `/actions/workflows/verify.yml/runs?head_sha=${commit}&event=push&branch=main&per_page=100`);
    const run = runs.filter(r => r.head_sha === commit && r.event === 'push' && r.head_branch === 'main')
      .sort((a, b) => b.run_number - a.run_number)[0];
    if (run?.status === 'completed') {
      const { jobs } = await call('GET', `/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      if (run.conclusion === 'success' && jobs.length && jobs.every(job => job.conclusion === 'success')) {
        return log(`Checks passed for ${commit}: run ${run.id}, ${jobs.length} jobs`);
      }
      throw new Error(`verify.yml run ${run.id} for ${commit} ended as ${run.conclusion}. ` +
        'Re-run it until it passes, then re-run this workflow.');
    }
    if (Date.now() >= end) throw new Error(`verify.yml has not finished for ${commit}`);
    log(`Waiting for verify.yml on ${commit}: ${run?.status || 'not started'}`);
  }
}

async function compareDraft(call, id, release, commit, assets) {
  const draft = await call('GET', `/releases/${id}`);
  const wrong = Object.entries({ draft: true, prerelease: false, tag_name: release.tag, name: release.title,
    body: release.body, target_commitish: commit }).filter(([key, value]) => draft[key] !== value).map(([key]) => key);
  if (draft.assets.map(a => a.name).sort().join() !== assets.map(a => a.name).sort().join()) wrong.push('asset names');
  for (const { name, bytes } of assets) {
    const found = draft.assets.find(a => a.name === name);
    if (found && sha256(await call('GET', `/releases/assets/${found.id}`, { raw: true })) !== sha256(bytes)) wrong.push(name);
  }
  if (wrong.length) throw new Error('The draft differs from what was sent: ' + wrong.join(', '));
}

async function publish(call, release, commit, assets, { log = console.log, ...checks } = {}) {
  const state = await inspect(call, release, commit);
  if (state === 'published') return log(`${release.tag} is already published. Nothing changed.`);
  await requireChecks(call, commit, { log, ...checks });

  // Drafts are visible only to people with write access. Leftovers of this workflow are rebuilt, others are not touched.
  const left = [];
  for (let page = 1; ; page++) {
    const list = await call('GET', `/releases?per_page=100&page=${page}`);
    left.push(...list.filter(r => r.draft && r.tag_name === release.tag));
    if (list.length < 100) break;
  }
  if (left.some(r => r.author?.login !== BOT.name)) throw new Error(`Someone else's draft uses ${release.tag}. Publish or delete it first.`);
  for (const { id } of left) await call('DELETE', `/releases/${id}`, { allow404: true });

  const draft = await call('POST', '/releases', { json: { tag_name: release.tag, target_commitish: commit,
    name: release.title, body: release.body, draft: true, prerelease: false } });
  const upload = draft.upload_url.replace(/\{.*$/, '');
  for (const { name, bytes } of assets) {
    await call('POST', `${upload}?name=${encodeURIComponent(name)}`,
      { bytes, type: TYPES[path.extname(name)] || 'application/octet-stream' });
  }
  await compareDraft(call, draft.id, release, commit, assets);
  log(`Draft ${draft.id} matches the notes and all ${assets.length} files`);

  let made;
  try {
    if (state === 'absent') {
      made = (await call('POST', '/git/tags', { json: { tag: release.tag, message: `${release.title}\n`,
        object: commit, type: 'commit', tagger: { ...BOT, date: new Date().toISOString() } } })).sha;
      await call('POST', '/git/refs', { json: { ref: `refs/tags/${release.tag}`, sha: made } });
    }
    if (await inspect(call, release, commit) !== 'resume') throw new Error(`Tag ${release.tag} was not created`);
    await call('PATCH', `/releases/${draft.id}`, { json: { draft: false, make_latest: 'legacy' } });
  } catch (error) {
    // The answer may be lost after the change was made, so look before undoing the tag.
    const now = await call('GET', `/releases/${draft.id}`).catch(() => {
      throw new Error(`${error.message}. The result could not be read back. Re-run this workflow.`);
    });
    if (now.draft) {
      if (made && !await call('GET', `/releases/tags/${release.tag}`, { allow404: true })
          && (await readTag(call, release.tag))?.id === made) {
        await call('DELETE', `/git/refs/tags/${release.tag}`, { allow404: true });
        log(`Removed tag ${release.tag} because publishing failed`);
      }
      throw error;
    }
  }
  const live = await call('GET', `/releases/${draft.id}`);
  if (live.draft) throw new Error(`${release.tag} is still a draft`);
  log(`Published ${live.html_url}`);
}

async function compareBaseline(call, tag) {
  const { version } = describe(tag.slice(1));
  const { assets } = await call('GET', `/releases/tags/${tag}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-baseline-'));
  const tree = path.join(dir, 'tree');
  git(['worktree', 'add', '--detach', tree, `refs/tags/${tag}`]);
  try {
    build(tree, version, path.join(dir, 'out'));
    const rows = [];
    for (const { name, bytes } of readAssets(path.join(dir, 'out'), version)) {
      const found = assets.find(a => a.name === name);
      const published = found && sha256(await call('GET', `/releases/assets/${found.id}`, { raw: true }));
      rows.push({ name, built: sha256(bytes), published, same: published === sha256(bytes) });
    }
    return { rows, same: rows.every(r => r.same) && assets.length === rows.length };
  } finally {
    git(['worktree', 'remove', '--force', tree]);
  }
}

async function main([command, value]) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_SHA: commit, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const call = github({ token, repo });
  const release = readRelease();
  const report = text => { console.log(text); if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, text + '\n'); };
  if (command !== 'build' && command !== 'trial' && git(['rev-parse', 'HEAD']) !== commit) throw new Error('The checkout is not GITHUB_SHA');
  if (command === 'check') {
    const needed = await inspect(call, release, commit) !== 'published';
    if (needed) await requireChecks(call, commit);
    report(needed ? `${release.tag}: publishing from ${commit}` : `${release.tag} is already published. Nothing to do.`);
    if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, `publish=${needed}\n`);
  } else if (command === 'build') {
    build(ROOT, release.version, path.resolve(value));
    process.stdout.write(fs.readFileSync(path.join(value, 'SHA256SUMS'), 'utf8'));
  } else if (command === 'publish') {
    await publish(call, release, commit, readAssets(value, release.version), { log: report });
  } else if (command === 'trial') {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-trial-')), 'out');
    build(ROOT, release.version, out);
    const published = await call('GET', `/releases/tags/${release.tag}`, { allow404: true });
    report(published ? `${release.tag} is already published. Merging this does not release anything.`
      : `**Merging this publishes ${release.tag} to everyone.**`);
    report('\nTrial build of this change:\n\n```\n' + fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8') + '```\n');
    const { rows, same } = await compareBaseline(call, value);
    report(`Rebuilt from tag ${value} and compared with the published files:\n\n| File | Built here | Published | Same |\n|---|---|---|---|`);
    report(rows.map(r => `| ${r.name} | \`${r.built}\` | \`${r.published}\` | ${r.same ? 'yes' : '**no**'} |`).join('\n'));
    if (!same) throw new Error(`The build no longer reproduces ${value}`);
  } else {
    throw new Error('Usage: release.cjs check | build <dir> | publish <dir> | trial <tag>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    // Escaped so that text from a file or an answer cannot start a workflow command of its own.
    console.error('::error::' + error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'));
    process.exitCode = 1;
  });
}

module.exports = { describe, readRelease, assetNames, build, github, inspect, requireChecks, publish, BOT };
