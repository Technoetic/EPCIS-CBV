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

const packageVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function readRelease(parity = checkParity()) {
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
        error = new Error(`${method} ${url} returned HTTP ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').slice(0, 300)}`);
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
  return { id: ref.object.sha, commit: object.sha, message: message.trim(), tagger: tagger?.name };
}

// published: nothing to do. absent: a new version. leftover: a run of this commit died between the tag and publishing.
async function inspect(call, release, commit) {
  if (await call('GET', `/releases/tags/${release.tag}`, { allow404: true })) return 'published';
  const tag = await readTag(call, release.tag);
  if (!tag) return 'absent';
  if (tag.commit === commit && tag.message === release.title && tag.tagger === BOT.name) return 'leftover';
  throw new Error(`Tag ${release.tag} exists on ${tag.commit} without a published release, and this workflow did not make it for ${commit}. ` +
    'See docs/releasing.md before touching the tag.');
}

async function requireChecks(call, commit, { wait = 60 * 60000, pause = 15000, log = console.log } = {}) {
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

// Re-runs keep their old commit. Once package.json changed on main after it (a revert, a later version),
// releasing the old commit would publish code that main has moved on from.
async function requireCurrent(call, release, commit) {
  const { content } = await call('GET', '/contents/package.json?ref=main');
  const { version } = JSON.parse(Buffer.from(content, 'base64').toString('utf8'));
  const [newest] = await call('GET', '/commits?sha=main&path=package.json&per_page=1');
  const { status } = await call('GET', `/compare/${newest.sha}...${commit}`);
  if (version !== release.version || (status !== 'ahead' && status !== 'identical')) {
    throw new Error(`package.json on main (${version}) has moved on from ${commit}, so ${release.tag} is not released from it`);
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

// Drafts are visible only to people with write access. A draft that a person made is never touched.
async function findDrafts(call, release) {
  const found = [];
  for (let page = 1; ; page++) {
    const list = await call('GET', `/releases?per_page=100&page=${page}`);
    found.push(...list.filter(r => r.draft && r.tag_name === release.tag));
    if (list.length < 100) break;
  }
  if (found.some(r => r.author?.login !== BOT.name)) throw new Error(`Someone else's draft uses ${release.tag}. Publish or delete it first.`);
  return found;
}

// First half: the files are in a draft. The workflow then signs the provenance of the same files.
async function makeDraft(call, release, commit, assets, { log = console.log, ...checks } = {}) {
  if (await inspect(call, release, commit) === 'published') return log(`${release.tag} is already published. Nothing changed.`);
  await requireChecks(call, commit, { log, ...checks });
  await requireCurrent(call, release, commit);

  // Start clean: remove what an earlier run of this workflow left.
  for (const { id } of await findDrafts(call, release)) {
    const now = await call('GET', `/releases/${id}`, { allow404: true });
    if (now && !now.draft) throw new Error(`${release.tag} was published by hand during this run`);
    await call('DELETE', `/releases/${id}`, { allow404: true });
  }
  // Looked up again here, because the checks above can take a while.
  const state = await inspect(call, release, commit);
  if (state === 'published') throw new Error(`${release.tag} was published by hand during this run`);
  if (state === 'leftover') await call('DELETE', `/git/refs/tags/${release.tag}`, { allow404: true });

  const draft = await call('POST', '/releases', { json: { tag_name: release.tag, target_commitish: commit,
    name: release.title, body: release.body, draft: true, prerelease: false } });
  const upload = draft.upload_url.replace(/\{.*$/, '');
  for (const { name, bytes } of assets) {
    await call('POST', `${upload}?name=${encodeURIComponent(name)}`,
      { bytes, type: TYPES[path.extname(name)] || 'application/octet-stream' });
  }
  await compareDraft(call, draft.id, release, commit, assets);
  log(`Draft ${draft.id} matches the notes and all ${assets.length} files`);
}

// Second half: nothing becomes public unless attested() accepts the files. The release is complete before it
// is published and never changed afterwards, so it can be immutable.
async function publishDraft(call, release, commit, assets, attested, { log = console.log } = {}) {
  const state = await inspect(call, release, commit);
  if (state === 'published') return log(`${release.tag} is already published. Nothing changed.`);
  const [draft, ...more] = await findDrafts(call, release);
  if (state !== 'absent' || !draft || more.length) {
    throw new Error(`Expected one draft and no tag for ${release.tag}. Re-run this job from the start.`);
  }
  await attested();
  log(`The provenance of all ${assets.length} files is signed and verified`);
  await requireCurrent(call, release, commit);
  await compareDraft(call, draft.id, release, commit, assets);

  // The tag object is not visible until a ref points at it.
  const { sha } = await call('POST', '/git/tags', { json: { tag: release.tag, message: `${release.title}\n`,
    object: commit, type: 'commit', tagger: { ...BOT, date: new Date().toISOString() } } });
  let placed = false;
  try {
    await call('POST', '/git/refs', { json: { ref: `refs/tags/${release.tag}`, sha } });
    placed = true;
    await call('PATCH', `/releases/${draft.id}`, { json: { draft: false, make_latest: 'legacy' } });
  } catch (error) {
    if (!await undo(call, release, draft.id, sha, placed, log)) throw error;
  }
  const live = await call('GET', `/releases/${draft.id}`);
  const tag = await readTag(call, release.tag);
  if (live.draft || tag?.id !== sha) throw new Error(`Look at ${release.tag} by hand: the release or its tag is not what was published`);
  log(`Published ${live.html_url}`);
}

// Removes the tag this run placed. Returns true if the release is public after all: the answer may be lost
// after the change was made. Never throws, so that the first error is the one reported.
async function undo(call, release, id, sha, placed, log) {
  try {
    if (!(await call('GET', `/releases/${id}`)).draft) return true;
    const taken = await call('GET', `/releases/tags/${release.tag}`, { allow404: true });
    const tag = await readTag(call, release.tag);
    if (!taken && (tag ? tag.id === sha : placed)) {
      await call('DELETE', `/git/refs/tags/${release.tag}`, { allow404: true });
      log(`Removed tag ${release.tag} because publishing failed`);
    }
  } catch (error) {
    log(`Tag ${release.tag} may remain without a release (${error.message}). Re-run this workflow to finish.`);
  }
  return false;
}

// The command that docs/releasing.md gives to users, on the files that were uploaded. A new attestation can take
// a moment to be found, so it is tried a few times.
async function requireAttestations(dir, version, commit, repo, { run = execFileSync, tries = 5, pause = 10000 } = {}) {
  for (const name of assetNames(version)) {
    for (let attempt = 1; ; attempt++) {
      try {
        run('gh', ['attestation', 'verify', path.join(dir, name), '--repo', repo,
          '--signer-workflow', `${repo}/.github/workflows/release.yml`, '--source-digest', commit],
        { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 120000 });
        break;
      } catch (error) {
        if (attempt >= tries) {
          throw new Error(`No valid provenance for ${name}, so nothing is published: ${String(error.stderr || error.message).trim()}`);
        }
      }
      await sleep(pause * attempt);
    }
  }
}

// The keys of a job and of its steps, for workflows in the plain style of this repository. The lines below a key are
// joined to its value. Everything else (quoted keys, {...}, other indentation) is an error, so that no key is missed.
function readJob(text, name) {
  const job = { steps: [] };
  // Many YAML readers also end a line, and with it a comment, at these. A key behind one would look like a comment here.
  if (/\r(?!\n)|[\x85\u2028\u2029]/.test(text)) throw new Error('a line ends with a character other than LF or CRLF');
  let inside = false, inSteps = false, step = null, open = null;
  const add = (to, key, value = '', indent) => {
    if (Object.hasOwn(to, key)) throw new Error(`${key} is there twice in job ${name}`);
    to[key] = value;
    open = { to, key, indent };
  };
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (/^ {0,2}[^ #]/.test(line)) { inside = line === `  ${name}:`; continue; }
    if (!inside || /^\s*(#|$)/.test(line)) continue;
    const ofJob = /^ {4}([\w-]+):(?: (.*))?$/.exec(line);
    const ofStep = inSteps && /^ {6}(- | {2})([\w-]+):(?: (.*))?$/.exec(line);
    if (ofJob) {
      inSteps = ofJob[1] === 'steps';
      if (inSteps) open = step = null;
      else add(job, ofJob[1], ofJob[2], 4);
    } else if (ofStep && (ofStep[1] === '- ' || step)) {
      if (ofStep[1] === '- ') job.steps.push(step = {});
      add(step, ofStep[2], ofStep[3], 8);
    } else if (open && line.search(/\S/) > open.indent) open.to[open.key] += '\n' + line.trim();
    else throw new Error(`cannot read this line of job ${name}: ${line.trim()}`);
  }
  return job;
}

// A pull request has no permission to sign, so all it can show is that publishing cannot skip the signature.
// Only what is known to be harmless is accepted: a key such as if, shell or defaults can switch a step off.
function signingStep(text = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8')) {
  const need = (ok, why) => {
    if (!ok) throw new Error(`release.yml must build, draft, sign the provenance of every file and publish, in that order: ${why}`);
  };
  const only = (keys, known, where) => {
    const other = keys.filter(key => !known.includes(key));
    need(!other.length, `${where} has ${other.join(', ')}`);
  };
  only([...text.matchAll(/^([^\s#][^:\r\n]*)/gm)].map(m => m[1]), ['name', 'on', 'permissions', 'concurrency', 'jobs'], 'the workflow');
  let job;
  try { job = readJob(text, 'publish'); } catch (error) { need(false, error.message); }
  only(Object.keys(job), ['name', 'needs', 'if', 'timeout-minutes', 'runs-on', 'environment', 'permissions', 'steps'], 'the job');
  for (const step of job.steps) {
    const where = `the step "${step.name || step.run || step.uses}"`;
    only(Object.keys(step), ['name', 'id', 'uses', 'with', 'env', 'run', 'timeout-minutes'], where);
    need([undefined, '\nGITHUB_TOKEN: ${{ github.token }}'].includes(step.env), `${where} sets other variables`);
  }
  // The whole list: any other action could use the write access of this job. The version of an action may change.
  const action = step => /^actions\/([\w-]+)@[0-9a-f]{40} # v[\d.]+$/.exec(step.uses)?.[1];
  const found = job.steps.map(step => step.run === undefined ? `uses ${action(step) ?? 'another action, ' + step.uses}` : `run ${step.run}`);
  const command = name => `run node scripts/release.cjs ${name} "$RUNNER_TEMP/release"`;
  const wanted = ['uses checkout', 'uses setup-node', command('build'), command('draft'), 'uses attest-build-provenance', command('publish')];
  need(found.join('\n') === wanted.join('\n'), `the steps are ${found.join(' | ') || 'missing'}`);
  const [checkout, node, build, draft, sign, publish] = job.steps.map(step => step.with?.replace(/(^|\s+)#.*$/gm, ''));
  need(sign === '\nsubject-path: ${{ runner.temp }}/release/*', 'not every file is signed');
  need(checkout === '\npersist-credentials: false', 'the checkout is not the plain one of this commit');
  need(/^\nnode-version: (["']?)[\d.x]+\1$/.test(node), 'setup-node sets more than the version');
  need([build, draft, publish].every(value => value === undefined), 'a command has a with');
  for (const name of ['id-token', 'attestations']) need(`${job.permissions}\n`.match(`\n${name}: write( #.*)?\n`), `${name}: write is missing`);
  // Another job that can write could publish without any of these steps. An alias (*x) could stand for the same.
  const writes = part => part.replace(/(^|\s)#.*$/gm, '$1').match(/:\s*(?:(["']?)write(?:-all)?\1\s*(?:$|[,}])|\*\w)/gm)?.length;
  need(writes(text) === writes(job.permissions), 'another job has write access');
  return job.steps[4].uses.replace('actions/', '');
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// What merging the pull request would do, as far as it can be known now.
async function forecast(call, version, base) {
  const { tag } = describe(version);
  if (await call('GET', `/releases/tags/${tag}`, { allow404: true })) {
    return `${tag} is already published, so merging this releases nothing. This changes if main gets an unpublished version first.`;
  }
  if (base !== 'main') return `${tag} is not published. It will be once this reaches main.`;
  const blocked = await readTag(call, tag) ? ` Tag ${tag} already exists and has to be sorted out first.` : '';
  return `**Merging this publishes ${tag} to everyone.**${blocked}`;
}

// The last argument is for tests: head() is the commit that is checked out, gh the options of requireAttestations.
async function main([command, value], env = process.env, fetch = globalThis.fetch,
  { head = () => git(['rev-parse', 'HEAD']), gh } = {}) {
  const commit = env.GITHUB_SHA;
  const call = github({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPOSITORY, fetch });
  const report = text => { console.log(text); if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n'); };
  const requireCheckout = () => { if (head() !== commit) throw new Error('The checkout is not GITHUB_SHA'); };
  if (command === 'check') {
    requireCheckout();
    const named = describe(packageVersion());
    const published = await call('GET', `/releases/tags/${named.tag}`, { allow404: true });
    if (!published) {
      const release = readRelease();
      await inspect(call, release, commit);
      await requireChecks(call, commit);
      await requireCurrent(call, release, commit);
    }
    report(published ? `${named.tag} is already published. Nothing to do.` : `${named.tag}: publishing from ${commit}`);
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `publish=${!published}\n`);
  } else if (command === 'build') {
    build(ROOT, readRelease().version, path.resolve(value));
    process.stdout.write(fs.readFileSync(path.join(value, 'SHA256SUMS'), 'utf8'));
  } else if (command === 'draft' || command === 'publish') {
    requireCheckout();
    const release = readRelease();
    const assets = readAssets(value, release.version);
    if (command === 'draft') await makeDraft(call, release, commit, assets, { log: report });
    else {
      await publishDraft(call, release, commit, assets,
        () => requireAttestations(path.resolve(value), release.version, commit, env.GITHUB_REPOSITORY, gh), { log: report });
    }
  } else if (command === 'trial') {
    const { version } = readRelease();
    const signing = signingStep();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-trial-'));
    try {
      build(ROOT, version, path.join(dir, 'out'));
      report(await forecast(call, version, env.GITHUB_BASE_REF));
      report('\nTrial build of this change:\n\n```\n' + fs.readFileSync(path.join(dir, 'out', 'SHA256SUMS'), 'utf8') + '```\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report(`Before publishing, \`${signing}\` signs the provenance of these files. This trial can only read, so nothing was signed here.\n`);
    const { rows, same } = await compareBaseline(call, value);
    report(`Rebuilt from tag ${value} and compared with the published files:\n\n| File | Built here | Published | Same |\n|---|---|---|---|`);
    report(rows.map(r => `| ${r.name} | \`${r.built}\` | \`${r.published}\` | ${r.same ? 'yes' : '**no**'} |`).join('\n'));
    if (!same) throw new Error(`The build no longer reproduces ${value}`);
  } else {
    throw new Error('Usage: release.cjs check | build <dir> | draft <dir> | publish <dir> | trial <tag>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    // Escaped so that text from a file or an answer cannot start a workflow command of its own.
    console.error('::error::' + error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'));
    process.exitCode = 1;
  });
}

module.exports = { describe, readRelease, assetNames, github, inspect, requireChecks, requireCurrent, makeDraft, publishDraft, requireAttestations, readJob, signingStep, forecast, main, BOT };
