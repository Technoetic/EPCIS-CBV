'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scaffoldKit } = require('../lib/scaffold.cjs');
const { runCheck } = require('../scripts/epcis.cjs');

const ROOT = path.resolve(__dirname, '..');

function sandbox(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-scaffold-'));
  const projectDir = path.join(dir, 'project');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(projectDir);
  fs.mkdirSync(outside);
  const lite = (more = {}) => scaffoldKit({ pluginRoot: ROOT, projectDir, profile: 'lite', ...more });
  try {
    return run({ projectDir, outside, lite });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('scaffold refuses a linked output folder at any depth, also with --force, and writes nothing', () => {
  // 'junction' makes a Windows junction and an ordinary symbolic link elsewhere.
  for (const [link, outSubdir] of [['traceability', 'traceability'], ['db', 'db/traceability'], ['traceability/sql', 'traceability'], ['.pg-traceability', 'traceability']]) {
    for (const force of [false, true]) {
      sandbox(({ projectDir, outside, lite }) => {
        const at = path.join(projectDir, link);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.symlinkSync(outside, at, 'junction');
        assert.throws(() => lite({ outSubdir, force }), /Refusing to write through the link/, `${link}, force ${force}`);
        assert.deepEqual(fs.readdirSync(outside), [], link);
        assert.ok(!fs.existsSync(path.join(projectDir, 'traceability', 'README.md')), link);
      });
    }
  }
});

test('--force replaces a file and leaves other names of the same file alone', () => {
  sandbox(({ projectDir, outside, lite }) => {
    lite();
    const own = path.join(outside, 'own.sql');
    const target = path.join(projectDir, 'traceability', 'sql', '01_schema.sql');
    fs.writeFileSync(own, 'keep');
    fs.rmSync(target);
    fs.linkSync(own, target);
    lite({ force: true });
    assert.equal(fs.readFileSync(own, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(ROOT, 'kits', 'lite', 'sql', '01_schema.sql'), 'utf8'));
  });
});

test('--force does not replace a README that is not from the kit', () => {
  sandbox(({ projectDir, lite }) => {
    const readme = path.join(projectDir, 'traceability', 'README.md');
    fs.mkdirSync(path.dirname(readme));
    fs.writeFileSync(readme, '# My project\n');
    assert.throws(() => lite({ force: true }), /README\.md in the output folder is not from this kit/);
    assert.equal(fs.readFileSync(readme, 'utf8'), '# My project\n');
    assert.deepEqual(fs.readdirSync(path.dirname(readme)), ['README.md']);
  });
});

test('both kits come with a guide, and the manifest holds the real SHA-256 of every file', () => {
  for (const profile of ['full', 'lite']) {
    sandbox(({ projectDir, lite }) => {
      const result = lite({ profile });
      const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
      assert.equal(manifest.files.length, result.fileCount);
      for (const f of manifest.files) {
        const bytes = fs.readFileSync(path.join(projectDir, f.path));
        assert.equal(f.sha256, crypto.createHash('sha256').update(bytes).digest('hex'), f.path);
        assert.equal(f.bytes, bytes.length, f.path);
      }
      assert.ok(manifest.files.some((f) => f.path === 'traceability/README.md'), profile);
      const guide = fs.readFileSync(path.join(result.outDir, 'README.md'), 'utf8');
      for (const part of ['## 설치 순서', '## 바꿀 값', '## 확인하기', '## 새 버전으로 올리기', `--profile ${profile}`]) assert.ok(guide.includes(part), `${profile}: ${part}`);
      // What the guide names must be there: files, and texts that have to be replaced.
      for (const [, file] of guide.matchAll(/-f (\S+\.sql)/g)) assert.ok(fs.existsSync(path.join(result.outDir, file)), `${profile}: ${file}`);
      const rows = [...guide.split('## 바꿀 값')[1].split('\n## ')[0].matchAll(/^\| `([^`]+)` \| (`.*?) \|/gm)];
      assert.ok(rows.length >= 3, profile);
      for (const [, text, where] of rows) {
        for (const [, file] of where.matchAll(/`([^`]+)`/g)) {
          const full = path.join(result.outDir, file);
          const files = file.endsWith('/') ? fs.readdirSync(full).map((n) => path.join(full, n)) : [full];
          assert.ok(files.some((f) => fs.readFileSync(f, 'utf8').includes(text)), `${profile}: ${text} in ${file}`);
        }
      }
      assert.equal(runCheck(result.outDir, { profile }).verdict, 'pass');
    });
  }
});
