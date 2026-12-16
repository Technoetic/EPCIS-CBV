'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isWithin } = require('./workspace.cjs');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listKitFiles(kitDir) {
  const out = [];
  function walk(dir, rel) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      // A kit may come from a working checkout that has run the Python tests.
      // Copy the templates, leaving local caches, logs and environment files behind.
      if (['__pycache__', '.venv', '.pytest_cache', '.git', 'node_modules', '.DS_Store', 'Thumbs.db'].includes(entry.name) ||
          /^(?:\.env(?:\..*)?|.*\.(?:py[co]|log|tmp))$/i.test(entry.name)) continue;
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) out.push({ rel: nextRel, full });
    }
  }
  walk(kitDir, '');
  return out;
}

function scaffoldKit({ pluginRoot, projectDir, profile = 'full', outSubdir = 'traceability', force = false }) {
  if (!['full', 'lite'].includes(profile)) {
    throw new Error(`Unsupported profile "${profile}": expected "full" or "lite"`);
  }
  if (!outSubdir || path.isAbsolute(outSubdir) || outSubdir.split(/[\\/]/).includes('..')) {
    throw new Error(`Invalid output subdirectory "${outSubdir}": must be a safe relative path inside the project`);
  }

  const pluginReal = fs.realpathSync.native(path.resolve(pluginRoot));
  const projectResolved = path.resolve(projectDir);
  if (!fs.existsSync(projectResolved) || !fs.statSync(projectResolved).isDirectory()) {
    throw new Error(`Target project directory does not exist: ${projectResolved}`);
  }
  const projectReal = fs.realpathSync.native(projectResolved);

  if (isWithin(pluginReal, projectReal) || isWithin(projectReal, pluginReal)) {
    throw new Error('Keep the plugin checkout directory separate from the target application directory');
  }

  const kitDir = path.join(pluginReal, 'kits', profile);
  if (!fs.existsSync(kitDir)) {
    throw new Error(`Kit directory missing: ${kitDir}`);
  }

  const targetRoot = path.resolve(projectReal, outSubdir);
  if (!isWithin(projectReal, targetRoot)) {
    throw new Error('Output directory escapes project root');
  }

  const kitFiles = listKitFiles(kitDir);
  const collisions = [];
  for (const item of kitFiles) {
    const dst = path.join(targetRoot, item.rel);
    if (fs.existsSync(dst)) collisions.push(path.posix.join(outSubdir.replace(/\\/g, '/'), item.rel));
  }
  if (collisions.length && !force) {
    throw new Error(
      `Refusing to overwrite ${collisions.length} existing file(s) without --force: ${collisions.slice(0, 5).join(', ')}`,
    );
  }

  const written = [];
  for (const item of kitFiles) {
    const dst = path.join(targetRoot, item.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const content = fs.readFileSync(item.full);
    fs.writeFileSync(dst, content);
    written.push({
      path: path.posix.join(outSubdir.replace(/\\/g, '/'), item.rel),
      bytes: content.length,
      sha256: sha256(content),
    });
  }

  const metaDir = path.join(projectReal, '.pg-traceability');
  fs.mkdirSync(metaDir, { recursive: true });
  const manifest = {
    schema: 'pg-traceability/scaffold-manifest/v1',
    targetPgMajor: 17,
    profile,
    outSubdir: outSubdir.replace(/\\/g, '/'),
    generatedAt: new Date().toISOString(),
    files: written,
  };
  const manifestPath = path.join(metaDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return {
    schema: manifest.schema,
    targetPgMajor: 17,
    profile,
    project: projectReal,
    outDir: targetRoot,
    manifestPath,
    fileCount: written.length,
    files: written,
  };
}

module.exports = { scaffoldKit };
