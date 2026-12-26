'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const { describe, readRelease, assetNames, github, inspect, requireChecks, makeDraft, publishDraft, requireAttestations,
  signingStep, forecast, main, BOT } = require('../scripts/release.cjs');

const COMMIT = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const release = describe('9.8.7', 'Notes\n');
const files = assetNames(release.version).map(name => ({ name, bytes: Buffer.from('content of ' + name) }));
const quiet = { log() {}, wait: 0, pause: 0 };

// An in-memory GitHub with the calls release.cjs makes. fault(method, url) returns 'before' (nothing happens),
// 'after' (the change is made, the answer is lost) or nothing. compare is how COMMIT stands to the last change
// of package.json on main, and onMain is the version there.
function fake({ fault = () => {}, conclusion = 'success', jobs = ['success', 'success'], status = 'completed', compare = 'ahead', onMain = release.version } = {}) {
  const hub = { fault, compare, onMain, releases: [], refs: {}, tags: {}, files: {}, writes: [], next: 1,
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
    ['GET', /^\/contents\/package\.json\?ref=main$/, () => reply(200, { content: Buffer.from(JSON.stringify({ version: hub.onMain })).toString('base64') })],
    ['GET', /^\/commits\?sha=main&path=package\.json&per_page=1$/, () => reply(200, [{ sha: 'e'.repeat(40) }])],
    ['GET', /^\/compare\/e{40}\.\.\.[0-9a-f]{40}$/, () => reply(200, { status: hub.compare })],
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
    const url = address.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
    const failure = hub.fault(method, url);
    if (failure === 'before') return new Response('unavailable', { status: 503 });
    const [, pattern, handle] = routes.find(([m, p]) => m === method && p.test(url)) || assert.fail(`${method} ${url}`);
    const json = typeof body === 'string' ? JSON.parse(body) : body;
    const { code, body: answer } = handle(url.match(pattern).slice(1), json);
    if (method !== 'GET') hub.writes.push(`${method} ${url}`);
    if (failure === 'after') throw new Error('connection lost');
    return new Response(code === 204 ? null : Buffer.isBuffer(answer) ? answer : JSON.stringify(answer ?? {}), { status: code });
  };
  hub.fetch = fetch;
  hub.call = github({ token: 't', repo: 'o/r', fetch, pause: 0 });
  // The two halves the workflow runs, with the signing step between them. attested stands for the check of the signature.
  hub.attested = async () => {};
  hub.publish = async (commit = COMMIT) => {
    await makeDraft(hub.call, release, commit, files, quiet);
    await publishDraft(hub.call, release, commit, files, () => hub.attested(), quiet);
  };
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
  assert.throws(() => readRelease({ ok: true, version: '9.8.7' }), /Missing release notes/);
  assert.throws(() => readRelease({ ok: false, version: current.version, errors: ['Version drift'] }), /Version drift/);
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

test('a failed write leaves no tag without a release, and the next run finishes', async () => {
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

test('a run that cannot read GitHub after tagging reports the first error, and the next run finishes', async () => {
  for (const read of [/^\/releases\/\d+$/, /^\/releases\/tags/, /^\/git\/ref/, /^\/git\/tags/]) {
    let tagged = false;
    const hub = fake({ fault: (m, u) => {
      if (m === 'PATCH') { tagged = true; return 'before'; }
      return tagged && m === 'GET' && read.test(u) ? 'before' : undefined;
    } });
    await assert.rejects(hub.publish(), /^Error: PATCH/);
    hub.fault = () => {};
    await hub.publish();
    assertPublished(hub);
  }
});

test('a run that fails again also removes the tag an earlier run left', async () => {
  for (const [method, pattern] of [['POST', /^\/releases$/], ['PATCH', /./]]) {
    let dead = false;
    const hub = fake({ fault: m => { if (dead) return 'before'; if (m === 'PATCH') { dead = true; return 'before'; } } });
    await assert.rejects(hub.publish());
    assert.ok(hub.refs[release.tag]);
    hub.fault = (m, u) => m === method && pattern.test(u) ? 'before' : undefined;
    await assert.rejects(hub.publish());
    assert.deepEqual(hub.refs, {});
  }
});

test('undoing never removes a tag or release that a person made during the run', async () => {
  const tagged = fake();
  tagged.fault = (m, u) => {
    if (m !== 'POST' || u !== '/git/refs') return undefined;
    tagged.refs[release.tag] = { type: 'commit', sha: COMMIT };
    return 'before';
  };
  await assert.rejects(tagged.publish());
  assert.deepEqual(tagged.refs[release.tag], { type: 'commit', sha: COMMIT });

  const published = fake();
  published.fault = m => {
    if (m !== 'PATCH') return undefined;
    if (published.releases.length === 1) published.releases.push({ id: 99, draft: false, tag_name: release.tag, assets: [] });
    return 'before';
  };
  await assert.rejects(published.publish());
  assert.ok(published.refs[release.tag]);
  assert.ok(published.releases.some(r => r.id === 99));
});

test('a commit whose package.json was changed on main since is not released', async () => {
  for (const options of [{ compare: 'behind' }, { compare: 'diverged' }, { onMain: '9.8.6' }]) {
    const hub = fake(options);
    await assert.rejects(hub.publish(), /package\.json on main .* has moved on/);
    assert.deepEqual(hub.writes, []);
  }
  const same = fake({ compare: 'identical' });
  await same.publish();
  assertPublished(same);
});

test('a leftover draft or tag that a person publishes or replaces during the run is kept', async () => {
  const leftover = async () => {
    let dead = false;
    const hub = fake({ fault: m => { if (dead) return 'before'; if (m === 'PATCH') { dead = true; return 'before'; } } });
    await assert.rejects(hub.publish());
    hub.writes.length = 0;
    return hub;
  };
  // When the run has read the checks, and when it has listed the drafts and looks at one again.
  for (const moment of [/^\/actions\/runs\/5\/jobs/, /^\/releases\/\d+$/]) {
    const hub = await leftover();
    hub.fault = (m, u) => { if (m === 'GET' && moment.test(u)) hub.releases[0].draft = false; };
    await assert.rejects(hub.publish(), /published by hand/);
    assert.deepEqual(hub.writes, []);
  }
  const replaced = await leftover();
  replaced.fault = (m, u) => { if (/jobs/.test(u)) replaced.refs[release.tag] = { type: 'commit', sha: COMMIT }; };
  await assert.rejects(replaced.publish(), /without a published release/);
  assert.deepEqual(replaced.refs[release.tag], { type: 'commit', sha: COMMIT });
});

test('drafts of other versions stay, and a POST is sent once', async () => {
  const hub = fake();
  hub.releases.push({ id: 99, draft: true, tag_name: 'v9.8.6', author: { login: BOT.name }, assets: [] });
  await hub.publish();
  assert.deepEqual(hub.releases.map(r => [r.tag_name, r.draft]), [['v9.8.6', true], [release.tag, false]]);
  let posts = 0;
  const failing = fake({ fault: m => { if (m === 'POST') { posts++; return 'before'; } } });
  await assert.rejects(failing.publish());
  assert.equal(posts, 1);
});

test('a pull request says what merging it does', async () => {
  const hub = fake();
  assert.match(await forecast(hub.call, release.version, 'main'), /^\*\*Merging this publishes v9\.8\.7 to everyone\.\*\*$/);
  assert.match(await forecast(hub.call, release.version, 'topic'), /once this reaches main/);
  await hub.publish();
  assert.match(await forecast(hub.call, release.version, 'main'), /releases nothing/);
});

test('the check step asks to publish only an unpublished version', {
  skip: fs.existsSync(path.join(__dirname, '../.git')) ? false : 'needs a Git checkout, and this is an unpacked copy',
}, async t => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim();
  const { version, tag } = readRelease();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-release-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'output');
  const check = async (hub, sha = head) => {
    fs.writeFileSync(output, '');
    await main(['check'], { GITHUB_SHA: sha, GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: output }, hub.fetch);
    return fs.readFileSync(output, 'utf8');
  };
  const absent = fake({ onMain: version });
  absent.runs[0].head_sha = head;
  assert.equal(await check(absent), 'publish=true\n');
  const done = fake({ conclusion: 'failure' });
  done.releases.push({ id: 1, draft: false, tag_name: tag, assets: [] });
  assert.equal(await check(done), 'publish=false\n');
  assert.deepEqual([absent.writes, done.writes], [[], []]);
  await assert.rejects(check(done, OTHER), /not GITHUB_SHA/);
  for (const step of ['draft', 'publish']) await assert.rejects(main([step, 'x'], { GITHUB_SHA: OTHER }, absent.fetch), /not GITHUB_SHA/);
  for (const options of [{ conclusion: 'failure' }, { compare: 'behind' }]) {
    const hub = fake({ onMain: version, ...options });
    hub.runs[0].head_sha = head;
    await assert.rejects(check(hub));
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

test('without a valid signature the release stays a complete draft, and the next run publishes it', async () => {
  const hub = fake();
  hub.attested = async () => { throw new Error('no attestations found'); };
  await assert.rejects(hub.publish(), /no attestations found/);
  assert.deepEqual([hub.refs, hub.tags], [{}, {}], 'nothing is tagged before the signature is checked');
  assert.deepEqual(hub.releases.map(r => [r.draft, r.assets.length]), [[true, files.length]]);
  hub.attested = async () => { assert.deepEqual(hub.refs, {}); };
  await hub.publish();
  assertPublished(hub);
});

test('a draft that changed while it was being signed is not published', async () => {
  const changes = [hub => { hub.files[hub.releases[0].assets[0].id] = Buffer.from('x'); }, hub => { hub.releases[0].body += 'x'; }];
  for (const change of changes) {
    const hub = fake();
    hub.attested = async () => change(hub);
    await assert.rejects(hub.publish(), /The draft differs/);
    assert.deepEqual([hub.refs, hub.releases.every(r => r.draft)], [{}, true]);
  }
  const alone = fake();
  await assert.rejects(publishDraft(alone.call, release, COMMIT, files, async () => {}, quiet), /Expected one draft/);
  assert.deepEqual(alone.writes, []);
});

test('a version that is reverted on main while its files are being signed is not published', async () => {
  for (const change of [{ onMain: '9.8.6' }, { onMain: '9.9.0' }, { compare: 'behind' }, { compare: 'diverged' }]) {
    const hub = fake();
    let drafted;
    hub.attested = async () => { drafted = hub.writes.length; Object.assign(hub, change); };
    await assert.rejects(hub.publish(), /package\.json on main .* has moved on/);
    assert.deepEqual([hub.refs, hub.tags, hub.writes.length], [{}, {}, drafted], 'nothing is written after signing');
    assert.deepEqual(hub.releases.map(r => [r.draft, r.assets.length]), [[true, files.length]]);
  }
  // main moves on without touching package.json: published as before.
  const other = fake({ compare: 'identical' });
  other.attested = async () => { other.compare = 'ahead'; };
  await other.publish();
  assertPublished(other);
});

test('every file is checked with the documented command, and a refusal is final after a few tries', async () => {
  const seen = [];
  await requireAttestations('out', '9.8.7', COMMIT, 'o/r', { run: (...call) => { seen.push(call); }, pause: 0 });
  assert.deepEqual(seen.map(([tool, args]) => [tool, ...args]), assetNames('9.8.7').map(name => ['gh', 'attestation', 'verify',
    path.join('out', name), '--repo', 'o/r', '--signer-workflow', 'o/r/.github/workflows/release.yml', '--source-digest', COMMIT]));
  let tries = 0;
  const late = () => { if (++tries < 3) throw new Error('not found yet'); };
  await requireAttestations('out', '9.8.7', COMMIT, 'o/r', { run: late, pause: 0 });
  assert.equal(tries, 2 + files.length);
  tries = 0;
  const refuse = () => { tries++; throw Object.assign(new Error('exit 1'), { stderr: 'HTTP 404: no attestations found\n' }); };
  await assert.rejects(requireAttestations('out', '9.8.7', COMMIT, 'o/r', { run: refuse, tries: 4, pause: 0 }),
    /No valid provenance for epcis-9\.8\.7\.zip, so nothing is published: HTTP 404/);
  assert.equal(tries, 4);
});

test('the publish command itself asks gh about every file, and publishes nothing that gh rejects', async t => {
  const { version, tag } = readRelease();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-release-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = assetNames(version);
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'content of ' + name);
  const hub = fake({ onMain: version });
  const asked = [];
  let refused = '';
  const run = (tool, args) => {
    asked.push([tool, ...args]);
    if (args[2].endsWith(refused)) throw Object.assign(new Error('exit 1'), { stderr: 'HTTP 404: no attestations found\n' });
  };
  const command = name => main([name, dir], { GITHUB_SHA: COMMIT, GITHUB_REPOSITORY: 'o/r' }, hub.fetch,
    { head: () => COMMIT, gh: { run, tries: 1, pause: 0 } });
  const expected = names.map(name => ['gh', 'attestation', 'verify', path.join(dir, name), '--repo', 'o/r',
    '--signer-workflow', 'o/r/.github/workflows/release.yml', '--source-digest', COMMIT]);

  await command('draft');
  assert.deepEqual(asked, []);
  const drafted = hub.writes.length;
  for (const [index, name] of names.entries()) {
    refused = name;
    asked.length = 0;
    await assert.rejects(command('publish'), /No valid provenance for .*, so nothing is published: HTTP 404/);
    assert.deepEqual(asked, expected.slice(0, index + 1));
    assert.deepEqual([hub.refs, hub.tags, hub.writes.length], [{}, {}, drafted], name);
    assert.deepEqual(hub.releases.map(r => [r.tag_name, r.draft, r.assets.length]), [[tag, true, names.length]]);
  }
  refused = 'no such file';
  asked.length = 0;
  await command('publish');
  assert.deepEqual(asked, expected);
  assert.deepEqual(hub.releases.map(r => r.draft), [false]);
  assert.equal(hub.tags[hub.refs[tag].sha].object.sha, COMMIT);
});

test('the trial notices a workflow that could publish without signing', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(signingStep(text), /^attest-build-provenance@[0-9a-f]{40} # v\d/);
  const step = /      - name: Sign where[^]+?(?=\n      - )/.exec(text)[0];
  for (const broken of [
    text.replace(step + '\n', ''),
    text.replace(step, step.trimEnd() + '\n        continue-on-error: true\n'),
    text.replace(step, step.trimEnd() + "\n        if: github.actor == 'x'\n"),
    text.replace('/release/*', '/release/*.zip'),
    text.replace('      id-token: write', '      id-token: none'),
    text.replace(step + '\n', '') + '\n' + step + '\n',
  ]) {
    assert.notEqual(broken, text);
    assert.throws(() => signingStep(broken), /in that order/);
  }
});

test('the trial notices a step that is switched off, whichever way it is written', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const change = (from, to) => {
    assert.equal(text.split(from).length, 2, from);
    return text.replace(from, () => to);
  };
  const sign = '      - name: Sign where these files were built\n';
  const job = '    environment: release\n';
  const command = name => `        run: node scripts/release.cjs ${name} "$RUNNER_TEMP/release"`;
  const refused = {
    'if as the first key': change(sign, '      - if: false\n        name: Sign\n'),
    'continue-on-error as the first key': change(sign, '      - continue-on-error: true\n        name: Sign\n'),
    'a quoted key': change(sign, sign + '        "if": false\n'),
    'a space before the colon': change(sign, sign + '        if : false\n'),
    'a step in braces': change(sign, '      - { if: false, name: Sign }\n' + sign),
    'another shell': change(command('draft'), command('draft') + '\n        shell: "true {0}"'),
    'other variables': change(sign, sign + '        env:\n          NODE_OPTIONS: --version\n'),
    'defaults of the job': change(job, job + '    defaults:\n      run:\n        shell: "true {0}"\n'),
    'defaults of the workflow': change('\njobs:\n', '\ndefaults:\n  run:\n    shell: "true {0}"\n\njobs:\n'),
    'the job may fail': change(job, job + '    continue-on-error: true\n'),
    'another command that publishes': change(sign, '      - run: gh release edit v1.0.0 --draft=false\n' + sign),
    'some files unsigned': change('/release/*\n', '/release/*\n          subject-name: x\n'),
  };
  for (const name of ['build', 'draft', 'publish']) {
    refused[name + ' || true'] = change(command(name), command(name) + ' || true');
    refused[name + ' || true on the next line'] = change(command(name), command(name) + '\n          || true');
    refused[name + ' in an echo'] = change(command(name), command(name).replace('run: ', 'run: echo '));
    refused[name + ' as a block'] = change(command(name), command(name).replace('run: ', 'run: |\n          exit 0\n          '));
  }
  for (const [name, broken] of Object.entries(refused)) assert.throws(() => signingStep(broken), /in that order: ./, name);
  for (const fine of [text.replace(/\n/g, '\r\n'), change(sign, '      # why\n\n      - name: Sign the files\n'),
    text.replace(/(attest-build-provenance@).*/, '$1' + 'a'.repeat(40) + ' # v5.0.0'),
    change('      id-token: write', '      # a comment\n      id-token: write')]) assert.match(signingStep(fine), /^attest-build-provenance@/);
});

test('the trial notices any other action, checkout or order in the job that publishes', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const [head, job] = text.split(/(?<=\n)(?=  publish:\n)/);
  const [front, ...steps] = job.replace(/^\s*(?:#.*)?\n/gm, '').trimEnd().split(/\n(?=      - )/);
  assert.equal(steps.length, 6);
  const build = list => [head + front, ...list].join('\n') + '\n';
  assert.match(signingStep(build(steps)), /^attest-build-provenance@/);
  const [checkout, node, , , sign] = steps;
  const hash = 'a'.repeat(40);
  const script = `      - uses: actions/github-script@${hash} # v8.0.0\n        with:\n          script: github.rest.repos.updateRelease({ draft: false })`;
  const without = index => steps.filter((_, i) => i !== index);
  const put = (index, ...more) => steps.toSpliced(index, 0, ...more);
  const instead = (index, from, to) => { assert.ok(steps[index].includes(from), from); return steps.with(index, steps[index].replace(from, () => to)); };
  const refused = {
    'a second checkout': put(4, checkout), 'a second signature': put(5, sign), 'no checkout': without(0), 'no setup-node': without(1),
    'an action of somebody else': put(2, `      - uses: someone/tool@${hash} # v1.0.0`), 'an action without a hash': put(2, '      - uses: actions/cache@v4'),
    'an action of this repository': put(2, '      - uses: ./.github/actions/sign'), 'a container': put(2, '      - uses: docker://alpine:3'),
    'setup-node before the checkout': [node, checkout, ...steps.slice(2)],
    'the draft before the build': [checkout, node, steps[3], steps[2], ...steps.slice(4)],
    'published before the signature': [...steps.slice(0, 4), steps[5], sign],
    'a checkout of another ref': instead(0, 'persist-credentials: false', 'persist-credentials: false\n          ref: topic'),
    'a checkout of another repository': instead(0, 'persist-credentials: false', 'repository: someone/copy\n          persist-credentials: false'),
    'a checkout that keeps its token': instead(0, 'persist-credentials: false', 'persist-credentials: true'),
    'a checkout with settings in braces': instead(0, 'with:\n          persist-credentials: false', 'with: { ref: topic }'),
    'setup-node with another server': steps.with(1, node + '\n          mirror: https://example.org/node'),
    'a tag in place of a hash': steps.with(0, checkout.replace(/@.*/, '@v7')),
    'a name without its owner': steps.with(0, checkout.replace(/actions\/checkout.*/, 'checkout')),
    'another action in place of the signature': instead(4, 'actions/attest-build-provenance', 'actions/attest-nothing'),
    'a command with the name of the action': steps.with(4, '      - run: uses attest-build-provenance'),
  };
  for (let index = 0; index <= steps.length; index++) refused[`github-script at place ${index}`] = put(index, script);
  for (const [name, list] of Object.entries(refused)) assert.throws(() => signingStep(build(list)), /^Error: release\.yml must .* in that order: ./, name);
  const newer = build(steps).replace(/@[0-9a-f]{40} # v[\d.]+/g, `@${hash} # v9.0.0`);
  assert.equal(signingStep(newer), `attest-build-provenance@${hash} # v9.0.0`);
  for (const list of [steps.with(1, node.replace(/node-version: .*/, "node-version: '24.x' # the newest LTS")), instead(0, 'with:', 'with: # nothing else'), steps.with(0, checkout + '\n          # why\n')]) signingStep(build(list));
});

test('the trial notices another job that can write, and a key that only YAML sees', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const job = permissions => `  early:\n    needs: check\n    runs-on: ubuntu-latest\n    permissions:${permissions}\n    steps:\n      - name: write\n        run: node scripts/release.cjs check\n\n`;
  const before = more => text.replace('\n  publish:\n', () => '\n' + more + '  publish:\n'), after = more => text + '\n' + more;
  for (const place of [before, after]) {
    for (const permissions of ['\n      contents: write', '\n      contents: "write"', "\n      contents:  'write' # why", '\n      contents: # why\n        write',
      ' write-all', ' "write-all"', ' { contents: write }', ' {contents: "write", actions: read}', ' *same']) {
      assert.throws(() => signingStep(place(job(permissions)).replace('name: write', 'name: Early')), /in that order: another job has write access/, permissions);
    }
    // A job that reads, whatever its names and comments say.
    signingStep(place(job('\n      contents: read # contents: write is only in the last job').replace('name: write', 'name: write the notes')));
  }
  assert.throws(() => signingStep(text.replace('\npermissions:\n  contents: read\n', '\npermissions: "write-all"\n')), /another job has write access/);

  const sign = '      - name: Sign where these files were built\n';
  assert.equal(text.split(sign).length, 2);
  for (const end of ['\r', '\x85', '\u2028', '\u2029']) {
    for (const hidden of ['if: false', 'continue-on-error: true']) {
      assert.throws(() => signingStep(text.replace(sign, `${sign}        # why${end}        ${hidden}\n`)), /in that order: a line ends with/, hidden);
    }
  }
});

test('a draft that differs from what was sent is not published', async () => {
  const changes = [r => { r.body += 'x'; }, r => { r.name = 'x'; }, r => { r.tag_name = 'v0.0.1'; }, r => { r.target_commitish = OTHER; }, r => { r.assets.pop(); },
    r => { r.assets.push({ id: 1, name: 'extra' }); }, (r, hub) => { hub.files[r.assets[0].id] = Buffer.from('x'); }];
  for (const change of changes) {
    const hub = fake();
    let read = 0;
    hub.fault = (m, u) => { if (m === 'GET' && /^\/releases\/\d+$/.test(u) && !read++) change(hub.releases[0], hub); };
    await assert.rejects(hub.publish(), /The draft differs/);
    assert.deepEqual([hub.refs, hub.releases.every(r => r.draft)], [{}, true]);
  }
});

test('the workflow keeps write access and publishing in one job on main', () => {
  const text = fs.readFileSync(path.join(__dirname, '../.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const [head, trial, check, last] = text.split(/\n  (?=(?:trial|check|publish):\n)/);
  assert.match(head, /\npermissions:\n  contents: read\n/);
  assert.match(trial, /if: .*github\.event_name == 'pull_request'\n/);
  for (const part of [head, trial, check]) assert.doesNotMatch(part, /: write/);
  assert.deepEqual(last.match(/\S+: write/g), ['contents: write', 'id-token: write', 'attestations: write']);
  for (const job of [check, last]) assert.match(job, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(last, /needs\.check\.outputs\.publish == 'true'/);
  for (const [, action] of text.matchAll(/uses: (.+)/g)) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40} # v/);
  for (const [, command] of text.matchAll(/run: (.*)/g)) assert.match(command, /^node scripts\/release\.cjs [^$|>{]*("\$RUNNER_TEMP\/release")?$/);
});
