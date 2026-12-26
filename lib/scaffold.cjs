'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isWithin } = require('./workspace.cjs');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function look(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Every existing step from the project down to `target` must be a real folder,
// and `target` itself a real file (or a folder, with `isFolder`). A link or a Windows junction could lead
// out of the project, so it is refused, with --force as well.
function refuseLinks(projectReal, target, isFolder = false) {
  const steps = path.relative(projectReal, target).split(path.sep).filter(Boolean);
  let current = projectReal;
  steps.forEach((step, i) => {
    current = path.join(current, step);
    const stat = look(current);
    if (!stat) return;
    const shown = path.relative(projectReal, current).split(path.sep).join('/');
    if (stat.isSymbolicLink()) throw new Error(`Refusing to write through the link "${shown}": it can lead out of the project. Remove the link or choose another --out`);
    if (!isWithin(projectReal, fs.realpathSync.native(current))) throw new Error(`Refusing to write to "${shown}": its real path is outside the project`);
    const folderNeeded = isFolder || i < steps.length - 1;
    if (stat.isDirectory() !== folderNeeded) throw new Error(`"${shown}" is ${folderNeeded ? 'a file, but a folder' : 'a folder, but a file'} is needed there`);
  });
}

function writeInside(projectReal, target, content, force) {
  refuseLinks(projectReal, target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!isWithin(projectReal, fs.realpathSync.native(path.dirname(target)))) throw new Error('Output directory escapes project root');
  // Make a new file instead of writing into the old one, which may be a hard link
  // to a file elsewhere.
  if (force) fs.rmSync(target, { force: true });
  fs.writeFileSync(target, content, { flag: 'wx' });
}

// A free name for the list of the earlier run. It says which files of the older
// folder were changed on site, so it is never overwritten.
function keepAs(manifestPath) {
  let made;
  try {
    made = new Date(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).generatedAt);
  } catch {
    // Not readable any more. The time of the file will do.
  }
  if (!made || Number.isNaN(made.getTime())) made = fs.statSync(manifestPath).mtime;
  const stem = path.join(path.dirname(manifestPath), 'manifest-' + made.toISOString().replace(/[-:]|\.\d+/g, ''));
  let kept = stem + '.json';
  for (let n = 2; look(kept); n++) kept = `${stem}-${n}.json`;
  return kept;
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

  // Look at every target first. Nothing is written if one of them is refused.
  const metaDir = path.join(projectReal, '.pg-traceability');
  const manifestPath = path.join(metaDir, 'manifest.json');
  const kitFiles = listKitFiles(kitDir);
  refuseLinks(projectReal, targetRoot, true);
  for (const target of [manifestPath, ...kitFiles.map((item) => path.join(targetRoot, item.rel))]) refuseLinks(projectReal, target);
  const collisions = [];
  for (const item of kitFiles) {
    const dst = path.join(targetRoot, item.rel);
    if (look(dst)) collisions.push(path.posix.join(outSubdir.replace(/\\/g, '/'), item.rel));
  }
  if (collisions.length && !force) {
    throw new Error(
      `Refusing to overwrite ${collisions.length} existing file(s) without --force: ${collisions.slice(0, 5).join(', ')}`,
    );
  }

  // --force renews kit files. It must not replace the README of the project itself.
  const guide = kitFiles.find((item) => item.rel === 'README.md');
  if (guide && look(path.join(targetRoot, guide.rel))) {
    const title = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/, 1)[0];
    if (title(path.join(targetRoot, guide.rel)) !== title(guide.full)) throw new Error('README.md in the output folder is not from this kit. Choose another --out');
  }

  const previousManifestPath = look(manifestPath) ? keepAs(manifestPath) : null;

  const written = [];
  for (const item of kitFiles) {
    const dst = path.join(targetRoot, item.rel);
    const content = fs.readFileSync(item.full);
    writeInside(projectReal, dst, content, force);
    written.push({
      path: path.posix.join(outSubdir.replace(/\\/g, '/'), item.rel),
      bytes: content.length,
      sha256: sha256(content),
    });
  }

  const manifest = {
    schema: 'pg-traceability/scaffold-manifest/v1',
    targetPgMajor: 17,
    profile,
    outSubdir: outSubdir.replace(/\\/g, '/'),
    generatedAt: new Date().toISOString(),
    files: written,
  };
  if (previousManifestPath) fs.renameSync(manifestPath, previousManifestPath);
  writeInside(projectReal, manifestPath, JSON.stringify(manifest, null, 2) + '\n', false);

  return {
    schema: manifest.schema,
    targetPgMajor: 17,
    profile,
    project: projectReal,
    outDir: targetRoot,
    manifestPath,
    ...(previousManifestPath ? { previousManifestPath } : {}),
    fileCount: written.length,
    files: written,
  };
}

module.exports = { scaffoldKit };
