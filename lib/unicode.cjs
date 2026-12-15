'use strict';

// Detects hidden bidirectional overrides and invisible format characters that could
// obscure malicious SQL/config directives in untrusted repositories (CVE-2021-42574 class).
const HIDDEN_UNICODE_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g;

function scanHiddenUnicode(text, relPath) {
  const findings = [];
  if (typeof text !== 'string' || !text.length) return findings;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    HIDDEN_UNICODE_RE.lastIndex = 0;
    let m;
    while ((m = HIDDEN_UNICODE_RE.exec(line)) !== null) {
      // Allow a single UTF-8 BOM at file start (line 1, col 1)
      if (i === 0 && m.index === 0 && m[0] === '\uFEFF') continue;
      const cp = m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      findings.push({
        file: relPath,
        line: i + 1,
        column: m.index + 1,
        codePoint: `U+${cp}`,
      });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}

module.exports = { scanHiddenUnicode };
