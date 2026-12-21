/*
  src/dock/cli/args.js — flag parser for the container commands.

  spec: { flagName: { short?: 'x', type: 'bool' | 'string' | 'list', default? } }
  Accepts --flag value, --flag=value, -x value, -xvalue, grouped booleans (-it, -dit),
  --no-flag for booleans and "--" to end flags. With stopAtPositional, everything
  after the first positional argument is left untouched (run IMAGE CMD…, exec NAME CMD…).
*/

'use strict';

class UsageError extends Error {}

function parseArgs(argv, spec, { stopAtPositional = false } = {}) {
  const opts = {};
  const byShort = {};
  for (const [name, def] of Object.entries(spec)) {
    if (def.short) byShort[def.short] = name;
    opts[name] = def.type === 'list' ? [] : def.default !== undefined ? def.default : def.type === 'bool' ? false : undefined;
  }
  const positionals = [];
  const set = (name, value) => {
    const def = spec[name];
    if (def.type === 'list') opts[name].push(value);
    else opts[name] = value;
  };

  let i = 0;
  const takeValue = (name, inline) => {
    if (inline !== undefined) return inline;
    if (i + 1 >= argv.length) throw new UsageError(`flag --${name} needs a value`);
    return argv[++i];
  };

  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      let [name, inline] = a.slice(2).split(/=(.*)/s);
      if (!spec[name] && name.startsWith('no-') && spec[name.slice(3)]?.type === 'bool') { opts[name.slice(3)] = false; continue; }
      if (!spec[name]) throw new UsageError(`unknown flag: --${name}`);
      if (spec[name].type === 'bool') set(name, inline === undefined ? true : !['false', '0'].includes(inline));
      else set(name, takeValue(name, inline));
      continue;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      const letters = a.slice(1);
      for (let j = 0; j < letters.length; j++) {
        const name = byShort[letters[j]];
        if (!name) throw new UsageError(`unknown flag: -${letters[j]}`);
        if (spec[name].type === 'bool') { set(name, true); continue; }
        const rest = letters.slice(j + 1).replace(/^=/, '');
        set(name, takeValue(name, rest || undefined));
        break;
      }
      continue;
    }
    positionals.push(a);
    if (stopAtPositional) { positionals.push(...argv.slice(i + 1)); break; }
  }
  return { opts, args: positionals };
}

// "1.5g", "512m", "100k", "2048" → bytes
function parseBytes(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([bkmgt]?)i?b?$/i.exec(String(v).trim());
  if (!m) throw new UsageError(`invalid size "${v}" (examples: 512m, 2g)`);
  const power = { '': 0, b: 0, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()];
  return Math.round(parseFloat(m[1]) * 1024 ** power);
}

// "30s", "1m30s", "500ms", "2" (seconds) → nanoseconds
function parseDuration(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(String(v))) return Math.round(parseFloat(v) * 1e9);
  let total = 0;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let m;
  let matched = '';
  while ((m = re.exec(v))) {
    total += parseFloat(m[1]) * { ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 }[m[2]];
    matched += m[0];
  }
  if (matched !== String(v)) throw new UsageError(`invalid duration "${v}" (examples: 30s, 1m30s)`);
  return Math.round(total);
}

// ["A=1", "B"] → { A: "1", B: process.env.B } (unset names are skipped)
function parseEnvList(list, env = process.env) {
  const out = [];
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i === -1) { if (env[kv] !== undefined) out.push(`${kv}=${env[kv]}`); } else out.push(kv);
  }
  return out;
}

function parseLabels(list) {
  return Object.fromEntries(list.map(l => { const i = l.indexOf('='); return i === -1 ? [l, ''] : [l.slice(0, i), l.slice(i + 1)]; }));
}

module.exports = { parseArgs, parseBytes, parseDuration, parseEnvList, parseLabels, UsageError };
