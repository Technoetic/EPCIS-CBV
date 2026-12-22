'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, readRelease, assetNames, github, inspect, requireChecks, publish, BOT } = require('../scripts/release.cjs');

const COMMIT = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const release = describe('9.8.7', 'Notes\n');
const files = assetNames(release.version).map(name => ({ name, bytes: Buffer.from('content of ' + name) }));
const quiet = { log() {}, wait: 0, pause: 0 };

// An in-memory GitHub with the calls release.cjs makes. fault(method, url) returns 'before' (nothing happens),
// 'after' (the change is made, the answer is lost) or nothing.
function fake({ fault = () => {}, conclusion = 'success', jobs = ['success', 'success'], status = 'completed' } = {}) {
  const hub = { fault, releases: [], refs: {}, tags: {}, files: {}, writes: [], next: 1,
    runs: [{ id: 5, run_number: 5, head_sha: COMMIT, event: 'push', head_branch: 'main', status, conclusion }] };
  const reply = (code, body) => ({ code, body });
  const byId = id => hub.releases.find(r => r.id === Number(id));
  const routes = [
    ['GET', /^\/releases\/tags\/(.+)$/, ([tag]) => { const r = hub.releases.find(x => !x.draft && x.tag_name === tag); return reply(r ? 200 : 404, r); }],
    ['GET', /^\/releases\?/, () => reply(200, hub.releases)],
    ['GET', /^\/releases\/assets\/(\d+)$/, ([id]) => reply(200, hub.files[id])],
    ['GET', /^\/releases\/(\d+)$/, ([id]) => reply(byId(id) ? 200 : 404, byId(id))],
    ['POST', /^\/releases$/, (_, body) => {
      const r = { ...body, id: hub.next++, author: { login: BOT.name }, assets: [], html_url: 'https://example.invalid' };
      r.upload_url = `https://uploads.github.com/releases/${r.id}/assets{?name,label}`;
      hub.releases.push(r);
      return reply(201, r);
    }],
    ['POST', /^https:\/\/uploads\.github\.com\/releases\/(\d+)\/assets\?name=(.+)$/, ([id, name], body) => {
      const asset = { id: hub.next++, name: decodeURIComponent(name) };
      hub.files[asset.id] = body;
      byId(id).assets.push(asset);
      return reply(201, asset);
    }],
    ['PATCH', /^\/releases\/(\d+)$/, ([id], body) => {
      const r = Object.assign(byId(id), body);
      if (!r.draft) assert.ok(hub.refs[r.tag_name], 'published before the tag existed');
      return reply(200, r);
    }],
    ['DELETE', /^\/releases\/(\d+)$/, ([id]) => {
      assert.ok(byId(id).draft, 'deleted a published release');
      hub.releases = hub.releases.filter(r => r !== byId(id));
      return reply(204);
    }],
    ['GET', /^\/git\/ref\/tags\/(.+)$/, ([tag]) => reply(hub.refs[tag] ? 200 : 404, { object: hub.refs[tag] })],
    ['GET', /^\/git\/tags\/(.+)$/, ([sha]) => reply(200, hub.tags[sha])],
    ['POST', /^\/git\/tags$/, (_, { message, tagger, object }) => {
      const sha = 'tag' + hub.next++;
      hub.tags[sha] = { sha, message, tagger, object: { sha: object } };
      return reply(201, hub.tags[sha]);
    }],
    ['POST', /^\/git\/refs$/, (_, { ref, sha }) => { hub.refs[ref.replace('refs/tags/', '')] = { type: 'tag', sha }; return reply(201, {}); }],
    ['DELETE', /^\/git\/refs\/tags\/(.+)$/, ([tag]) => { delete hub.refs[tag]; return reply(204); }],
    ['GET', /^\/actions\/workflows\/verify\.yml\/runs\?/, () => reply(200, { workflow_runs: hub.runs })],
    ['GET', /^\/actions\/runs\/5\/jobs\?/, () => reply(200, { jobs: jobs.map(c => ({ conclusion: c })) })],
  ];
  const fetch = async (address, { method, body }) => {
    const url = address.replace('https://api.github.com/repos/o/r', '');
    const failure = hub.fault(method, url);
    if (failure === 'before') return new Response('unavailable', { status: 503 });
    const [, pattern, handle] = routes.find(([m, p]) => m === method && p.test(url)) || assert.fail(`${method} ${url}`);
    const json = typeof body === 'string' ? JSON.parse(body) : body;
    const { code, body: answer } = handle(url.match(pattern).slice(1), json);
    if (method !== 'GET') hub.writes.push(`${method} ${url}`);
    if (failure === 'after') throw new Error('connection lost');
    return new Response(code === 204 ? null : Buffer.isBuffer(answer) ? answer : JSON.stringify(answer ?? {}), { status: code });
  };
  hub.call = github({ token: 't', repo: 'o/r', fetch, pause: 0 });
  hub.publish = (commit = COMMIT) => publish(hub.call, release, commit, files, quiet);
  return hub;
}

function assertPublished(hub) {
  assert.equal(hub.releases.length, 1);
  const [live] = hub.releases;
  assert.deepEqual([live.draft, live.tag_name, live.name, live.body], [false, release.tag, release.title, release.body]);
  assert.deepEqual(live.assets.map(a => [a.name, String(hub.files[a.id])]), files.map(f => [f.name, String(f.bytes)]));
  const tag = hub.tags[hub.refs[release.tag].sha];
  assert.deepEqual([tag.object.sha, tag.message, tag.tagger.name], [COMMIT, release.title + '\n', BOT.name]);
}

test('the release files and notes of the current version can be described', () => {
  const current = readRelease();
  assert.equal(current.title, 'EPCIS & CBV v' + current.version);
  assert.equal(assetNames(current.version).length, 5);
  for (const bad of ['1.2', '1.2.3-rc.1', '1.2.3\n', '01.2.3', '$(id)']) assert.throws(() => describe(bad), /Unsupported/);
});

test('a new version is drafted, compared, tagged and published in that order', async () => {
  const hub = fake();
  await hub.publish();
  assertPublished(hub);
  assert.deepEqual(hub.writes.map(w => w.replace(/\?.*/, '')), ['POST /releases',
    ...files.map(() => 'POST https://uploads.github.com/releases/1/assets'), 'POST /git/tags', 'POST /git/refs', 'PATCH /releases/1']);
  const before = hub.writes.length;
  await hub.publish();
  await hub.publish(OTHER);
  assert.equal(hub.writes.length, before, 'a published version must not change');
});

test('a failure at any step leaves no tag without a release, and the next run finishes', async () => {
  const clean = fake();
  await clean.publish();
  for (const [index, target] of clean.writes.entries()) {
    const matches = (method, url) => `${method} ${url}` === target;
    for (const kind of ['before', 'after']) {
      // The step keeps failing during the first run, and GitHub can still be read.
      const hub = fake({ fault: (m, u) => matches(m, u) ? kind : undefined });
      await hub.publish().catch(() => {});
      const live = hub.releases.some(r => !r.draft);
      assert.equal(Boolean(hub.refs[release.tag]), live, `${kind} ${target}`);
      hub.fault = () => {};
      await hub.publish();
      assertPublished(hub);

      // The runner dies at the step, so nothing can be cleaned up.
      let dead = false;
      const killed = fake({ fault: (m, u) => { if (dead) return 'before'; if (matches(m, u)) { dead = true; return kind; } } });
      await assert.rejects(killed.publish(), undefined, `${kind} ${target} (${index})`);
      killed.fault = () => {};
      await killed.publish();
      assertPublished(killed);
    }
  }
});

test('a tag or draft made by someone else is never taken over', async () => {
  const mine = { message: release.title + '\n', tagger: BOT, object: { sha: COMMIT } };
  for (const tag of [{ ...mine, object: { sha: OTHER } }, { ...mine, tagger: { name: 'A person' } }, { ...mine, message: 'other' }]) {
    const hub = fake();
    hub.refs[release.tag] = { type: 'tag', sha: 'x' };
    hub.tags.x = { sha: 'x', ...tag };
    await assert.rejects(hub.publish(), /without a published release/);
    assert.deepEqual(hub.writes, []);
  }
  const light = fake();
  light.refs[release.tag] = { type: 'commit', sha: COMMIT };
  await assert.rejects(inspect(light.call, release, COMMIT), /without a published release/);
  const draft = fake();
  draft.releases.push({ id: 99, draft: true, tag_name: release.tag, author: { login: 'person' }, assets: [] });
  await assert.rejects(draft.publish(), /Someone else's draft/);
  assert.deepEqual(draft.writes, []);
});

test('nothing is written unless verify.yml passed for exactly this commit', async () => {
  for (const options of [{ conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress', conclusion: null },
    { jobs: ['success', 'skipped'] }, { jobs: [] }]) {
    const hub = fake(options);
    await assert.rejects(hub.publish(), /verify\.yml/);
    assert.deepEqual(hub.writes, []);
  }
  for (const change of [{ head_sha: OTHER }, { event: 'pull_request' }, { head_branch: 'topic' }]) {
    const hub = fake();
    Object.assign(hub.runs[0], change);
    await assert.rejects(hub.publish(), /has not finished/);
  }
  const rerun = fake();
  rerun.runs.push({ ...rerun.runs[0], run_number: 6, conclusion: 'failure' });
  await assert.rejects(requireChecks(rerun.call, COMMIT, quiet), /ended as failure/);
});

test('a draft that differs from the built files is not published', async () => {
  const hub = fake();
  const { call } = hub;
  await assert.rejects(publish(async (method, url, options) => {
    const answer = await call(method, url, options);
    return options?.raw ? Buffer.concat([answer, Buffer.from('x')]) : answer;
  }, release, COMMIT, files, quiet), /The draft differs/);
  assert.deepEqual([Object.keys(hub.refs), hub.releases.every(r => r.draft)], [[], true]);
});

test('the workflow keeps write access and publishing in one job on main', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const [head, trial, check, last] = text.split(/\n  (?=(?:trial|check|publish):\n)/);
  assert.match(head, /\npermissions:\n  contents: read\n/);
  assert.match(trial, /if: .*github\.event_name == 'pull_request'\n/);
  for (const part of [head, trial, check]) assert.doesNotMatch(part, /: write/);
  assert.equal(last.match(/: write/g).length, 1);
  for (const job of [check, last]) assert.match(job, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(last, /needs\.check\.outputs\.publish == 'true'/);
  for (const [, action] of text.matchAll(/uses: (.+)/g)) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40} # v/);
  for (const [, command] of text.matchAll(/run: (.*)/g)) assert.match(command, /^node scripts\/release\.cjs [^$|>{]*("\$RUNNER_TEMP\/release")?$/);
});
