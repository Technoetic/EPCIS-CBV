'use strict';

// A small PostgreSQL statement reader. It does not parse the grammar. It splits a
// file into statements the way psql does and gives every statement one canonical
// spelling, so a rule written once matches "Two\n Lines", quoted names and CRLF.
//
//   code  words in lower case, comments gone, one space between tokens, string
//         contents replaced by "~". Nothing inside a string can satisfy a rule.
//   text  the same positions with the string contents kept.
//   bodies  dollar-quoted (or quoted AS '...') function and DO bodies, apart.

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMBER = /(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const PARAM = /\$\d+/y;
const DOLLAR = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const COLON = /::|:=|:/y;
const OPERATOR = /(?:-(?!-)|\/(?!\*)|[+*<>=~!@#%^&|?`])+/y;
const SIMPLE_NAME = /^[a-z_\u0080-\uffff][a-z0-9_$\u0080-\uffff]*$/;

// One name as `code` prints it: mes.shipments, "Order Details", 생산.출하
const PART = '(?:"[^"]+"|[\\w$\\u0080-\\uffff]+)';
const NAME = `${PART}(?:\\.${PART}){0,2}`;

function match(regex, source, at) {
  regex.lastIndex = at;
  const found = regex.exec(source);
  return found ? found[0] : null;
}

function lineIndex(source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return (at) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= at) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

class Statement {
  constructor(tokens, file, lineOf) {
    this.file = file;
    this.tokens = tokens;
    this.lineOf = lineOf;
    this.line = lineOf(tokens[0].at);
    const starts = [];
    let code = '';
    let text = '';
    let glue = true;
    for (const t of tokens) {
      if (!glue && t.value !== '.') {
        code += ' ';
        text += ' ';
      }
      starts.push(code.length);
      if (t.type === 'string') {
        code += `'${'~'.repeat(t.value.length)}'`;
        text += `'${t.value}'`;
      } else {
        const shown = t.type === 'body' ? '$$' : t.value;
        code += shown;
        text += shown;
      }
      glue = t.value === '.' && t.type === 'mark';
    }
    this.starts = starts;
    this.code = code;
    this.text = text;
  }

  // Source line of a position in `code` or `text`.
  lineAt(index) {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid] <= index) low = mid;
      else high = mid - 1;
    }
    return this.lineOf(this.tokens[low].at);
  }

  strings() {
    return this.tokens.filter((t) => t.type === 'string').map((t) => t.value);
  }

  // Function and DO bodies, each read as statements of its own.
  get bodies() {
    if (!this.read) {
      this.read = [];
      const program = /^(?:create (?:or replace )?(?:function|procedure)|do)\b/.test(this.code);
      this.tokens.forEach((t, i) => {
        const before = this.tokens[i - 1]?.value;
        const quoted = program && t.type === 'string' && (before === 'as' || this.tokens[0].value === 'do' && before !== 'language');
        if (t.type !== 'body' && !quoted) return;
        const base = this.lineOf(t.at) - 1;
        const parsed = readSql(t.value, this.file, base);
        this.read.push({ text: t.value, line: base + 1, statements: parsed.statements, problems: parsed.problems });
      });
    }
    return this.read;
  }
}

function readSql(source, file = '', baseLine = 0) {
  const statements = [];
  const problems = [];
  const includes = [];
  const index = lineIndex(source);
  const lineOf = (at) => baseLine + index(at);
  let tokens = [];
  let depth = 0;
  let atomic = 0;
  let copyData = false;
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;

  const push = (type, value, at) => tokens.push({ type, value, at });
  const problem = (message, at) => problems.push({ file, line: lineOf(at), message });
  function finish() {
    if (tokens.length) {
      const st = new Statement(tokens, file, lineOf);
      statements.push(st);
      copyData = /^copy\b.*\bfrom stdin\b/.test(st.code);
    }
    tokens = [];
    depth = 0;
    atomic = 0;
  }
  function quoted(at, escapes) {
    let value = '';
    let j = at + 1;
    for (;;) {
      const next = source.indexOf("'", j);
      if (next === -1) return null;
      if (escapes) {
        const slash = source.indexOf('\\', j);
        if (slash !== -1 && slash < next) {
          value += source.slice(j, slash + 2);
          j = slash + 2;
          continue;
        }
      }
      value += source.slice(j, next);
      if (source[next + 1] !== "'") return { value, end: next + 1 };
      value += "'";
      j = next + 2;
    }
  }

  while (i < source.length) {
    const c = source[i];
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\u00a0') {
      if (c === '\n' && copyData && !tokens.length) {
        const end = /^\\\.[ \t\r]*$/m;
        const rest = source.slice(i + 1);
        const stop = end.exec(rest);
        copyData = false;
        if (!stop) {
          problem('COPY data without its closing \\. line', i);
          break;
        }
        i += 1 + stop.index + stop[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (c === '-' && source[i + 1] === '-') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      let level = 1;
      let j = i + 2;
      while (level && j < source.length) {
        if (source[j] === '*' && source[j + 1] === '/') {
          level--;
          j += 2;
        } else if (source[j] === '/' && source[j + 1] === '*') {
          level++;
          j += 2;
        } else j++;
      }
      if (level) problem('comment is never closed', i);
      i = j;
      continue;
    }
    if (c === '\\') {
      if (source[i + 1] === ';') {
        finish();
        i += 2;
        continue;
      }
      let end = source.indexOf('\n', i);
      if (end === -1) end = source.length;
      const meta = source.slice(i + 1, end).trim();
      const include = /^(i|ir|include|include_relative)\s+(.+)$/.exec(meta);
      // \g, \gset, \gexec and friends send the statement written so far.
      if (/^(?:g|gset|gexec|gx|gdesc|crosstabview|watch)\b/.test(meta)) finish();
      else if (include) {
        finish();
        const target = include[2].trim().replace(/^'(.*)'$/, '$1');
        includes.push({ at: statements.length, relative: include[1] !== 'i' && include[1] !== 'include', target, line: lineOf(i) });
      } else if (/^copy\b.*\bfrom\s+stdin\b/i.test(meta)) copyData = true;
      i = end;
      continue;
    }
    if (c === "'") {
      const str = quoted(i, false);
      if (!str) {
        problem('string is never closed', i);
        break;
      }
      const last = tokens[tokens.length - 1];
      // 'a' newline 'b' is one constant.
      if (last?.type === 'string' && last.end !== undefined && /\n/.test(source.slice(last.end, i))) {
        last.value += str.value;
        last.end = str.end;
      } else {
        push('string', str.value, i);
        tokens[tokens.length - 1].end = str.end;
      }
      i = str.end;
      continue;
    }
    if (c === '"') {
      const end = source.indexOf('"', i + 1);
      if (end === -1) {
        problem('quoted name is never closed', i);
        break;
      }
      const name = source.slice(i + 1, end);
      push('name', SIMPLE_NAME.test(name) ? name : `"${name}"`, i);
      i = end + 1;
      continue;
    }
    if (c === '$') {
      const param = match(PARAM, source, i);
      if (param) {
        push('word', param, i);
        i += param.length;
        continue;
      }
      const tag = match(DOLLAR, source, i);
      if (tag) {
        const end = source.indexOf(tag, i + tag.length);
        if (end === -1) {
          problem(`dollar quote ${tag} is never closed`, i);
          break;
        }
        push('body', source.slice(i + tag.length, end), i + tag.length);
        i = end + tag.length;
        continue;
      }
    }
    const word = match(WORD, source, i);
    if (word) {
      const next = source[i + word.length];
      if (next === "'" && /^(?:e|b|x|n)$/i.test(word)) {
        const str = quoted(i + word.length, /^e$/i.test(word));
        if (!str) {
          problem('string is never closed', i);
          break;
        }
        push('string', str.value, i);
        i = str.end;
        continue;
      }
      const value = word.toLowerCase();
      if (value === 'atomic' && tokens[tokens.length - 1]?.value === 'begin' && tokens[0].value === 'create') atomic = 1;
      else if (atomic && value === 'case') atomic++;
      else if (atomic && value === 'end') atomic--;
      push('word', value, i);
      i += word.length;
      continue;
    }
    const other = match(NUMBER, source, i) || match(COLON, source, i) || match(OPERATOR, source, i);
    if (other) {
      push('mark', other, i);
      i += other.length;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ';') {
      const rule = depth > 0 && tokens[0]?.value === 'create' && tokens.slice(1, 4).some((t) => t.value === 'rule');
      if (!atomic && !rule) {
        finish();
        i++;
        continue;
      }
    }
    push('mark', c, i);
    i++;
  }
  finish();
  return { statements, problems, includes };
}

// End of the bracket that opens at `open` in `code`. -1 when it never closes.
function closing(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(' || code[i] === '[') depth++;
    else if (code[i] === ')' || code[i] === ']') {
      depth--;
      if (!depth) return i;
    }
  }
  return -1;
}

// Positions of the parts of code[from, to) between top-level separators.
function parts(code, from, to, separator = ',') {
  const out = [];
  let depth = 0;
  let start = from;
  let i = from;
  while (i < to) {
    const c = code[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (!depth && code.startsWith(separator, i)) {
      out.push([start, i]);
      i += separator.length;
      start = i;
      continue;
    }
    i++;
  }
  out.push([start, to]);
  return out.map(([a, b]) => {
    while (a < b && code[a] === ' ') a++;
    while (b > a && code[b - 1] === ' ') b--;
    return [a, b];
  }).filter(([a, b]) => a < b);
}

module.exports = { NAME, PART, Statement, closing, parts, readSql };
