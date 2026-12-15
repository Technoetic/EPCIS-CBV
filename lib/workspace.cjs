'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { scanHiddenUnicode } = require('./unicode.cjs');

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10000;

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
]);

function isWithin(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function classifyFile(relPosix) {
  const base = path.posix.basename(relPosix).toLowerCase();
  const ext = path.posix.extname(base);

  if (ext === '.sql') return 'sql';
  if (ext === '.py') return 'python';
  if (base === 'pg_hba.conf' || base.endsWith('.pg_hba.conf') || base.includes('pg_hba')) return 'pg_hba';
  if (base === 'pgbouncer.ini' || base.includes('pgbouncer')) return 'pgbouncer';
  if (base.includes('pgbackrest')) return 'pgbackrest';
  if (base.includes('patroni') && (ext === '.yml' || ext === '.yaml')) return 'patroni';
  if (base.includes('keepalived') && ext === '.conf') return 'keepalived';
  if (base.includes('haproxy') && (ext === '.cfg' || ext === '.conf')) return 'haproxy';
  if (base.includes('alert') && (ext === '.yml' || ext === '.yaml')) return 'prometheus';
  if (ext === '.service') return 'systemd';
  if (base === 'postgresql.conf' || base.endsWith('.conf')) return 'pg_conf';
  if (ext === '.sh' || ext === '.bash') return 'shell';
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile') || /^(docker-)?compose.*\.ya?ml$/.test(base)) {
    return 'docker';
  }
  if (['.js', '.cjs', '.mjs', '.ts'].includes(ext)) return 'js_ts';
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  return null;
}

function isLikelyBinary(buf) {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function decodeStrictUtf8(buf) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return decoder.decode(buf);
}

function scanWorkspace(projectDir) {
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }
  const rootReal = fs.realpathSync.native(resolved);
  const files = [];
  const skipped = [];
  const skippedByReason = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0]));
  const unicodeFindings = [];
  let totalBytes = 0;
  let visited = 0;

  function recordSkip(relPosix, reason) {
    skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
    if (skipped.length < 200) skipped.push({ file: relPosix, reason });
  }

  function walk(dirReal, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      recordSkip(relDir || '.', 'UNREADABLE_FILE');
      return;
    }

    for (const entry of entries) {
      if (visited >= MAX_FILES) {
        recordSkip(relDir ? `${relDir}/${entry.name}` : entry.name, 'BUDGET_EXCEEDED');
        return;
      }
      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      const fullPath = path.join(dirReal, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        walk(fullPath, relPosix);
        continue;
      }

      let realTarget;
      try {
        realTarget = fs.realpathSync.native(fullPath);
      } catch {
        recordSkip(relPosix, 'UNREADABLE_FILE');
        continue;
      }
      if (!isWithin(rootReal, realTarget)) {
        recordSkip(relPosix, 'SYMLINK_OUTSIDE_ROOT');
        continue;
      }

      let stat;
      try {
        stat = fs.statSync(realTarget);
      } catch {
        recordSkip(relPosix, 'UNREADABLE_FILE');
        continue;
      }
      if (!stat.isFile()) continue;

      const kind = classifyFile(relPosix);
      if (!kind) continue;

      visited++;
      if (stat.size > MAX_FILE_BYTES) {
        recordSkip(relPosix, 'OVERSIZED_FILE');
        continue;
      }
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) {
        recordSkip(relPosix, 'BUDGET_EXCEEDED');
        continue;
      }

      let buf;
      try {
        buf = fs.readFileSync(realTarget);
      } catch {
        recordSkip(relPosix, 'UNREADABLE_FILE');
        continue;
      }
      if (isLikelyBinary(buf)) {
        recordSkip(relPosix, 'BINARY_FILE');
        continue;
      }

      let text;
      try {
        text = decodeStrictUtf8(buf);
      } catch {
        recordSkip(relPosix, 'INVALID_UTF8');
        continue;
      }
      totalBytes += buf.length;

      const uni = scanHiddenUnicode(text, relPosix);
      if (uni.length) unicodeFindings.push(...uni);

      files.push({
        path: relPosix,
        fullPath: realTarget,
        kind,
        bytes: buf.length,
        text,
      });
    }
  }

  walk(rootReal, '');
  return {
    root: rootReal,
    files,
    totalBytes,
    skipped,
    skippedByReason,
    unicodeFindings,
  };
}

module.exports = {
  SKIP_REASONS,
  classifyFile,
  isWithin,
  scanWorkspace,
};
