/*
  src/dock/build/buildfile.js — Build file (Containerfile) parser and variable expansion.

  Supports: parser directives (escape, syntax), line continuations, comments,
  JSON (exec) and shell forms, instruction flags (--from, --chown, --chmod,
  --platform, --mount (repeatable), ...), heredocs in RUN/COPY/ADD
  (<<EOF, <<-EOF, <<"EOF") and $VAR / ${VAR} / ${VAR:-x} / ${VAR:+x} expansion.
*/

'use strict';

function buildError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

const JSON_FORMS = new Set(['RUN', 'CMD', 'ENTRYPOINT', 'COPY', 'ADD', 'SHELL', 'VOLUME']);

function parseDirectives(lines) {
  const directives = { escape: '\\' };
  for (const line of lines) {
    const m = /^#\s*([a-zA-Z]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!m) break;
    directives[m[1].toLowerCase()] = m[2];
  }
  if (directives.escape !== '\\' && directives.escape !== '`') throw buildError(`invalid escape token '${directives.escape}'`);
  return directives;
}

// Splits "--from=build --chown=1:1 src dst" into flags and the remaining text.
// Repeatable flags (--mount) also collect every value in mounts.
function takeFlags(rest) {
  const flags = {};
  const mounts = [];
  let s = rest;
  for (;;) {
    const m = /^--([a-zA-Z-]+)(?:=(\S*))?\s+/.exec(s);
    if (!m) break;
    const name = m[1].toLowerCase();
    flags[name] = m[2] ?? 'true';
    if (name === 'mount') mounts.push(m[2] ?? '');
    s = s.slice(m[0].length);
  }
  return { flags, mounts, rest: s };
}

const HEREDOC = /<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

/*
  Reads the bodies of the heredocs started on a line from raw[from…].
  Returns { heredocs: [{ name, content, expand, chomp }], next } where next is
  the index of the first line after the last terminator.
*/
function readHeredocs(line, raw, from, startLine) {
  const heredocs = [];
  let i = from;
  for (const m of line.matchAll(HEREDOC)) {
    const chomp = m[1] === '-';
    const name = m[3];
    const body = [];
    for (;;) {
      if (i >= raw.length) throw buildError(`line ${startLine}: heredoc <<${name} has no terminating "${name}" line`);
      const l = raw[i++];
      if ((chomp ? l.replace(/^\t+/, '') : l) === name) break;
      body.push(chomp ? l.replace(/^\t+/, '') : l);
    }
    heredocs.push({ name, content: body.length ? body.join('\n') + '\n' : '', expand: !m[2], chomp });
  }
  return { heredocs, next: i };
}

function parseJsonArray(text) {
  if (!text.startsWith('[')) return null;
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) && v.every(x => typeof x === 'string') ? v : null;
  } catch (_) {
    return null;
  }
}

function parseBuildFile(text) {
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  const directives = parseDirectives(raw);
  const esc = directives.escape;
  const instructions = [];
  let buf = '';
  let startLine = 0;

  for (let i = 0; i < raw.length; i++) {
    let line = raw[i];
    if (!buf && /^\s*$/.test(line)) continue;
    if (/^\s*#/.test(line)) continue;              // comments, also inside continuations
    if (!buf) startLine = i + 1;
    const trimmed = line.replace(/\s+$/, '');
    if (trimmed.endsWith(esc)) {
      buf += trimmed.slice(0, -1);
      continue;
    }
    buf += line;
    const m = /^\s*(\S+)\s*(.*)$/s.exec(buf);
    buf = '';
    if (!m) continue;
    const cmd = m[1].toUpperCase();
    let rest = m[2].trim();
    const { flags, mounts = [], rest: afterFlags } = ['COPY', 'ADD', 'RUN', 'FROM', 'HEALTHCHECK'].includes(cmd) ? takeFlags(rest + ' ') : { flags: {}, rest };
    rest = afterFlags.trim();
    let heredocs = [];
    let heredocText = null;
    if (['RUN', 'COPY', 'ADD'].includes(cmd) && !rest.startsWith('[') && new RegExp(HEREDOC.source).test(rest)) {
      const h = readHeredocs(rest, raw, i + 1, startLine);
      heredocs = h.heredocs;
      // the shell form with the bodies and terminators, as a shell reads it
      heredocText = [rest, ...raw.slice(i + 1, h.next)].join('\n');
      i = h.next - 1;
    }
    const json = JSON_FORMS.has(cmd) ? parseJsonArray(rest) : null;
    instructions.push({ cmd, flags, mounts, args: rest, json, heredocs, heredocText, line: startLine, original: m[0].trim().replace(/\s+/g, ' ') });
  }
  return { directives, instructions };
}

/* ── variable expansion ─────────────────────────────────────────────────── */

function expand(str, env) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && str[i + 1] === '$') { out += '$'; i++; continue; }
    if (ch !== '$') { out += ch; continue; }
    if (str[i + 1] === '{') {
      const end = str.indexOf('}', i + 2);
      if (end === -1) throw buildError(`missing '}' in "${str}"`);
      const body = str.slice(i + 2, end);
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::([-+])(.*))?$/s.exec(body);
      if (!m) throw buildError(`unsupported variable expression \${${body}}`);
      const val = env[m[1]];
      if (m[2] === '-') out += val ? val : expand(m[3], env);
      else if (m[2] === '+') out += val ? expand(m[3], env) : '';
      else out += val ?? '';
      i = end;
      continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(str.slice(i + 1));
    if (!m) { out += '$'; continue; }
    out += env[m[0]] ?? '';
    i += m[0].length;
  }
  return out;
}

// Splits whitespace-separated words, honouring quotes (for COPY/ENV/LABEL arguments).
function splitWords(str) {
  const words = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < str.length) cur += str[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (ch === '\\' && i + 1 < str.length) { cur += str[++i]; has = true; continue; }
    if (/\s/.test(ch)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) throw buildError(`unterminated quote in "${str}"`);
  if (has || cur) words.push(cur);
  return words;
}

// "k=v k2=v2" or legacy "k v" → [[k, v], ...]
function parseKeyValues(str, cmd) {
  const words = splitWords(str);
  if (words.length && !words[0].includes('=')) {
    if (cmd === 'ARG') return [[words[0], undefined]];
    const space = str.trim().search(/\s/);
    if (space === -1) throw buildError(`${cmd} requires a value: ${str}`);
    return [[str.trim().slice(0, space), splitWords(str.trim().slice(space + 1)).join(' ')]];
  }
  return words.map(w => {
    const i = w.indexOf('=');
    if (i === -1) {
      if (cmd === 'ARG') return [w, undefined];
      throw buildError(`${cmd} names can not be blank: ${w}`);
    }
    return [w.slice(0, i), w.slice(i + 1)];
  });
}

/* Parses "--interval=5s" style durations into nanoseconds. */
function parseDuration(s) {
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  const unit = { ns: 1, us: 1e3, µs: 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 };
  let total = 0;
  let matched = '';
  for (const m of s.matchAll(re)) { total += parseFloat(m[1]) * unit[m[2]]; matched += m[0]; }
  if (matched !== s) throw buildError(`invalid duration "${s}"`);
  return Math.round(total);
}

module.exports = { parseBuildFile, expand, splitWords, parseKeyValues, parseDuration, buildError, HEREDOC };
