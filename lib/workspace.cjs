'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { scanHiddenUnicode } = require('./unicode.cjs');

// SECURITY.md quotes these numbers. test/check-coverage.test.cjs compares them.
const LIMITS = Object.freeze({
  fileBytes: 4 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  files: 10000,
  entries: 200000,
});

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pg-traceability',
  'dist',
  'build',
  '.next',
  'target',
]);

const SKIP_REASONS = Object.freeze([
  'SYMLINK_OUTSIDE_ROOT',
  'OVERSIZED_FILE',
  'BINARY_FILE',
  'INVALID_UTF8',
  'UNREADABLE_FILE',
  'BUDGET_EXCEEDED',
  'UNSUPPORTED_FORMAT',
]);

const HINTS = Object.freeze({
  INVALID_UTF8: 'not UTF-8 (often CP949 on Korean Windows). Convert it: iconv -f CP949 -t UTF-8 old.sql > new.sql, or save it as UTF-8 in the editor',
  BINARY_FILE: 'contains zero bytes. If it is UTF-16 without a byte order mark, save it as UTF-8',
  OVERSIZED_FILE: `larger than ${LIMITS.fileBytes / 1024 / 1024} MiB. For a dump, use pg_dump --schema-only`,
  BUDGET_EXCEEDED: `more than ${LIMITS.files} files or ${LIMITS.totalBytes / 1024 / 1024} MiB. Point --project at the database folder`,
  UNSUPPORTED_FORMAT: 'a packed dump or a template. Unpack or render it first',
  SYMLINK_OUTSIDE_ROOT: 'a link that leaves the project folder is not followed',
  UNREADABLE_FILE: 'the file or folder could not be opened',
});

// Read what the controls are about before the bulk of the program code, so that
// a large repository runs out of budget on JavaScript and not on the schema.
const LATE = new Set(['js_ts', 'yaml', 'other_code', 'app_conf']);

function isWithin(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function classifyFile(relPosix) {
  const base = path.posix.basename(relPosix).toLowerCase();
  const ext = path.posix.extname(base);

  if (['.sql', '.pgsql', '.psql', '.ddl'].includes(ext)) return 'sql';
  if (ext === '.py') return 'python';
  if (base === 'pg_hba.conf' || base.endsWith('.pg_hba.conf') || base.includes('pg_hba')) return 'pg_hba';
  if (base === 'pgbouncer.ini' || base.includes('pgbouncer')) return 'pgbouncer';
  if (base.includes('pgbackrest')) return 'pgbackrest';
  if (base.includes('patroni') && (ext === '.yml' || ext === '.yaml')) return 'patroni';
  if (base.includes('keepalived') && ext === '.conf') return 'keepalived';
  if (base.includes('haproxy') && (ext === '.cfg' || ext === '.conf')) return 'haproxy';
  if (base.includes('alert') && (ext === '.yml' || ext === '.yaml')) return 'prometheus';
  if (ext === '.service' || ext === '.mount') return 'systemd';
  if (base === 'fstab') return 'fstab';
  if (base === 'postgresql.conf' || base.endsWith('.conf')) return 'pg_conf';
  if (['.sh', '.bash', '.ps1', '.bat', '.cmd'].includes(ext)) return 'shell';
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile') || /^(docker-)?compose.*\.ya?ml$/.test(base)) {
    return 'docker';
  }
  if (['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx'].includes(ext)) return 'js_ts';
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (['.java', '.kt', '.cs', '.vb', '.go', '.php', '.rb', '.rs', '.scala'].includes(ext)) return 'other_code';
  if (['.ini', '.cfg', '.properties', '.toml'].includes(ext)) return 'app_conf';
  return null;
}

// Files that hold a schema or a setting, but in a form this check cannot read.
const UNSUPPORTED = /\.sql\.(?:gz|zip|bz2|xz|zst|7z)$|\.(?:dump|pgdump|backup)$|\.(?:sql|conf|ini|ya?ml)\.(?:j2|erb|tpl|tmpl|template|mustache|hbs)$/i;

function isLikelyBinary(buf) {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// UTF-8, or UTF-16 with a byte order mark (what older Windows tools write).
function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe && !(buf[2] === 0 && buf[3] === 0)) return { text: new TextDecoder('utf-16le', { fatal: true }).decode(buf) };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be', { fatal: true }).decode(buf) };
  if (isLikelyBinary(buf)) return { reason: 'BINARY_FILE' };
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf) };
}

function scanWorkspace(projectDir) {
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }
  const rootReal = fs.realpathSync.native(resolved);
  const files = [];
  const skipped = [];
  const notOpened = [];
  let notOpenedCount = 0;
  const skippedByReason = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0]));
  const unicodeFindings = [];
  const candidates = [];
  let totalBytes = 0;
  let entriesSeen = 0;

  function recordSkip(relPosix, reason) {
    skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
    if (skipped.length < 200) skipped.push({ file: relPosix, reason, hint: HINTS[reason] });
  }
  // Both lists stop at 200 entries; the counts do not.
  const leaveOut = (relPosix, why) => {
    notOpenedCount++;
    if (notOpened.length < 200) notOpened.push({ path: relPosix, why });
  };

  function walk(dirReal, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      recordSkip(relDir || '.', 'UNREADABLE_FILE');
      return;
    }

    for (const entry of entries) {
      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (++entriesSeen > LIMITS.entries) {
        if (entriesSeen === LIMITS.entries + 1) recordSkip(relPosix, 'BUDGET_EXCEEDED');
        return;
      }
      const fullPath = path.join(dirReal, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) leaveOut(relPosix, 'a dependency, build or tool folder');
        else if (entry.name.startsWith('.') && entry.name !== '.github') leaveOut(relPosix, 'a hidden folder');
        else walk(fullPath, relPosix);
        continue;
      }
      if (/^\.env(?:\.|$)/i.test(entry.name)) {
        leaveOut(relPosix, 'an environment file, which may hold real secrets');
        continue;
      }
      const kind = classifyFile(relPosix);
      if (UNSUPPORTED.test(entry.name)) {
        recordSkip(relPosix, 'UNSUPPORTED_FORMAT');
        continue;
      }
      if (!kind && !entry.isSymbolicLink()) continue;

      let realTarget;
      let stat;
      try {
        realTarget = fs.realpathSync.native(fullPath);
        stat = fs.statSync(realTarget);
      } catch {
        if (kind) recordSkip(relPosix, 'UNREADABLE_FILE');
        continue;
      }
      if (!isWithin(rootReal, realTarget)) {
        if (kind || stat.isDirectory()) recordSkip(relPosix, 'SYMLINK_OUTSIDE_ROOT');
        continue;
      }
      if (!kind || !stat.isFile()) continue;
      candidates.push({ path: relPosix, real: realTarget, kind, size: stat.size });
    }
  }

  walk(rootReal, '');
  const ordered = [...candidates.filter((c) => !LATE.has(c.kind)), ...candidates.filter((c) => LATE.has(c.kind))];
  for (const [index, item] of ordered.entries()) {
    if (index >= LIMITS.files || totalBytes + item.size > LIMITS.totalBytes) {
      recordSkip(item.path, item.size > LIMITS.fileBytes ? 'OVERSIZED_FILE' : 'BUDGET_EXCEEDED');
      continue;
    }
    if (item.size > LIMITS.fileBytes) {
      recordSkip(item.path, 'OVERSIZED_FILE');
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(item.real);
    } catch {
      recordSkip(item.path, 'UNREADABLE_FILE');
      continue;
    }
    let decoded;
    try {
      decoded = decodeText(buf);
    } catch {
      decoded = { reason: 'INVALID_UTF8' };
    }
    if (decoded.reason) {
      recordSkip(item.path, decoded.reason);
      continue;
    }
    const { text } = decoded;
    totalBytes += buf.length;

    const uni = scanHiddenUnicode(text, item.path);
    if (uni.length) unicodeFindings.push(...uni);

    files.push({
      path: item.path,
      fullPath: item.real,
      kind: item.kind,
      bytes: buf.length,
      text,
    });
  }

  return {
    root: rootReal,
    files,
    totalBytes,
    skipped,
    skippedByReason,
    notOpened,
    notOpenedCount,
    unicodeFindings,
  };
}

module.exports = {
  LIMITS,
  SKIP_REASONS,
  classifyFile,
  isWithin,
  scanWorkspace,
};
