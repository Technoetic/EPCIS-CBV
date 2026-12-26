'use strict';

// Detects hidden bidirectional overrides and invisible format characters that could
// obscure malicious SQL/config directives in untrusted repositories (CVE-2021-42574 class).
const HIDDEN_UNICODE_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g;

// Characters that a script or an emoji needs to be written correctly. They are quiet
// there and nowhere else: between two ASCII letters they only hide something.
const PLAIN = /^[A-Za-z0-9_]$/;
const RTL_SCRIPT = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const JOINING_SCRIPT = /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]$/u;
// Written without spaces: a zero-width space marks where a line may break.
const UNSPACED_SCRIPT = /^[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]$/u;
const EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]$/u;

function belongsToText(char, line, at) {
  // Look past other invisible characters next to it.
  const skip = /^[\u200B-\u200F\u061C]$/;
  const before = [...line.slice(Math.max(0, at - 8), at)].filter((c) => !skip.test(c)).at(-1) || '';
  const after = [...line.slice(at + 1, at + 9)].find((c) => !skip.test(c)) || '';
  if (PLAIN.test(before) && PLAIN.test(after)) return false;
  if (char === '\u200D' && EMOJI.test(before) && EMOJI.test(after)) return true;
  if (char === '\u200C' || char === '\u200D') return JOINING_SCRIPT.test(before) || JOINING_SCRIPT.test(after);
  if (char === '\u200B') return UNSPACED_SCRIPT.test(before) || UNSPACED_SCRIPT.test(after);
  if (char === '\u200E' || char === '\u200F' || char === '\u061C') return RTL_SCRIPT.test(line);
  return false;
}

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
      if (belongsToText(m[0], line, m.index)) continue;
      const cp = m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      findings.push({
        file: relPath,
        line: i + 1,
        column: m.index + 1,
        codePoint: `U+${cp}`,
        message: `U+${cp} ${/[\u202A-\u202E\u2066-\u2069]/.test(m[0]) ? 'changes the order in which the line is shown' : 'is invisible here'}; delete it (column ${m.index + 1})`,
      });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}

module.exports = { scanHiddenUnicode };
