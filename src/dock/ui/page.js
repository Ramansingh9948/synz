/*
  src/dock/ui/page.js — the dashboard page served by `synz ui`.

  One self-contained page (no CDN, works offline). Everything it shows that
  comes from containers (names, labels, logs) is set with textContent, never
  as HTML. It talks only to /api/* and /ui/* on the same origin with the
  session token from the URL fragment (#t=TOKEN, optionally &tab=settings).
*/

'use strict';

const fs = require('fs');
const path = require('path');

// The brand mark (native/brand) as data: URIs: the page's CSP allows images only from data:.
function brandImage(name) {
  try { return `data:image/png;base64,${fs.readFileSync(path.join(__dirname, '..', '..', '..', 'native', 'brand', name)).toString('base64')}`; }
  catch (_) { return ''; }
}
const FAVICON = brandImage('favicon-64.png');
const LOGO = brandImage('favicon-64.png');

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dock dashboard</title>
${FAVICON ? `<link rel="icon" type="image/png" href="${FAVICON}">` : ''}
<style>
:root {
  --bg: #f6f7f9; --panel: #ffffff; --text: #18202b; --muted: #5d6878; --line: #e3e7ed;
  --accent: #3b5bdb; --ok: #2b8a3e; --warn: #c27b00; --bad: #c92a2a; --chip: #eef1f6; --code: #0f1720; --codetext: #d6e2f0;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f1318; --panel: #171c23; --text: #e3e8ef; --muted: #8d98a8; --line: #26303b;
    --accent: #7c95ff; --ok: #51cf66; --warn: #fcc419; --bad: #ff6b6b; --chip: #212833; --code: #0a0d11; --codetext: #c9d6e6;
  }
}
:root[data-theme="dark"] {
  --bg: #0f1318; --panel: #171c23; --text: #e3e8ef; --muted: #8d98a8; --line: #26303b;
  --accent: #7c95ff; --ok: #51cf66; --warn: #fcc419; --bad: #ff6b6b; --chip: #212833; --code: #0a0d11; --codetext: #c9d6e6;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
header { display: flex; align-items: center; gap: 12px; padding: 12px 20px; background: var(--panel); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 2; }
header h1 { font-size: 16px; margin: 0; letter-spacing: .2px; }
header .logo { width: 24px; height: 24px; border-radius: 6px; }
header .meta { color: var(--muted); font-size: 12px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); display: inline-block; }
.dot.on { background: var(--ok); }
.spacer { flex: 1; }
nav { display: flex; gap: 4px; padding: 10px 20px 0; flex-wrap: wrap; }
nav button { border: 0; background: none; color: var(--muted); padding: 8px 12px; border-radius: 8px 8px 0 0; cursor: pointer; font: inherit; }
nav button.active { color: var(--text); background: var(--panel); border: 1px solid var(--line); border-bottom-color: var(--panel); }
main { padding: 0 20px 24px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 0 10px 10px 10px; padding: 14px; overflow-x: auto; }
.toolbar { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
.toolbar label { color: var(--muted); font-size: 13px; display: flex; gap: 6px; align-items: center; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .4px; }
tr.row { cursor: pointer; }
tr.row:hover td { background: var(--chip); }
tr.sel td { background: var(--chip); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: var(--chip); color: var(--muted); }
.badge.running { color: var(--ok); } .badge.exited, .badge.dead { color: var(--bad); } .badge.paused, .badge.created, .badge.restarting { color: var(--warn); }
.muted { color: var(--muted); }
button.btn { font: inherit; font-size: 12.5px; border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 7px; padding: 4px 9px; cursor: pointer; }
button.btn:hover { border-color: var(--accent); }
button.btn.danger:hover { border-color: var(--bad); color: var(--bad); }
button.btn:disabled { opacity: .45; cursor: default; }
.actions { display: flex; gap: 6px; }
.detail { margin-top: 14px; border-top: 1px solid var(--line); padding-top: 14px; display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 14px; }
@media (max-width: 860px) { .detail { grid-template-columns: 1fr; } }
pre.logs { background: var(--code); color: var(--codetext); margin: 0; padding: 12px; border-radius: 8px; height: 360px; overflow: auto; white-space: pre-wrap; word-break: break-all; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.stats { display: grid; gap: 10px; }
.stat { background: var(--chip); border-radius: 8px; padding: 10px 12px; }
.stat .k { color: var(--muted); font-size: 12px; } .stat .v { font-size: 18px; font-weight: 600; margin-top: 2px; }
.bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; margin-top: 6px; } .bar > i { display: block; height: 100%; background: var(--accent); width: 0; transition: width .4s; }
dl { display: grid; grid-template-columns: 110px minmax(0,1fr); gap: 4px 10px; margin: 0; font-size: 13px; } dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.empty { color: var(--muted); padding: 24px; text-align: center; }
#toast { position: fixed; right: 16px; bottom: 16px; max-width: 420px; display: grid; gap: 8px; z-index: 5; }
#toast div { background: var(--panel); border: 1px solid var(--bad); color: var(--text); padding: 10px 12px; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.15); }
#locked { padding: 60px 20px; text-align: center; color: var(--muted); }
#toast div.ok { border-color: var(--ok); }
input.search, .form input[type=text], .form input[type=number], .form textarea, .form select { font: inherit; font-size: 13px; color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: 7px; padding: 5px 8px; }
input.search { min-width: 220px; }
tr.group td { background: var(--chip); font-weight: 600; cursor: default; }
.form { display: grid; gap: 18px; max-width: 760px; }
.form fieldset { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin: 0; display: grid; gap: 10px; }
.form legend { font-weight: 600; padding: 0 6px; }
.form .field { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: 10px; align-items: center; }
.form .field > span { color: var(--muted); font-size: 13px; }
.form textarea { min-height: 54px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.form .hint { color: var(--muted); font-size: 12px; grid-column: 2; margin-top: -6px; }
@media (max-width: 640px) { .form .field { grid-template-columns: 1fr; } .form .hint { grid-column: 1; } }
pre.term { background: var(--code); color: var(--codetext); margin: 0; padding: 12px; border-radius: 8px; height: 360px; overflow: auto; white-space: pre-wrap; word-break: break-all; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; outline: none; }
pre.term:focus { box-shadow: 0 0 0 2px var(--accent); }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: 7px; overflow: hidden; }
.seg button { border: 0; background: var(--panel); color: var(--muted); font: inherit; font-size: 12.5px; padding: 4px 10px; cursor: pointer; }
.seg button.on { background: var(--chip); color: var(--text); }
</style>
</head>
<body>
<header>
  ${LOGO ? `<img class="logo" src="${LOGO}" alt="SYNZ" width="24" height="24">` : ''}
  <span class="dot" id="dot"></span>
  <h1>synz</h1>
  <span class="meta" id="meta">connecting…</span>
  <span class="spacer"></span>
  <button class="btn" id="theme" title="Switch light / dark">◐</button>
</header>
<div id="locked" hidden>This page needs the link printed by <span class="mono">synz ui</span> (it carries the session token).</div>
<nav id="tabs"></nav>
<main><div class="card" id="view"></div></main>
<div id="toast"></div>
<script>
(function () {
  'use strict';
  var token = (location.hash.match(/t=([0-9a-f]+)/) || [])[1] || sessionStorage.getItem('synz-ui-token');
  var startTab = (location.hash.match(/tab=([a-z]+)/) || [])[1];
  if (token) { sessionStorage.setItem('synz-ui-token', token); history.replaceState(null, '', location.pathname); }

  var root = document.documentElement;
  try { var t = localStorage.getItem('synz-ui-theme'); if (t) root.setAttribute('data-theme', t); } catch (e) {}
  document.getElementById('theme').onclick = function () {
    var dark = root.getAttribute('data-theme') ? root.getAttribute('data-theme') === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    var next = dark ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('synz-ui-theme', next); } catch (e) {}
  };

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'class') n.className = attrs[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null && attrs[k] !== false) n.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function toast(msg, ok) {
    var box = el('div', { text: msg, class: ok ? 'ok' : '' });
    document.getElementById('toast').appendChild(box);
    setTimeout(function () { box.remove(); }, 6000);
  }
  function api(method, path, body, prefix) {
    var headers = { 'x-synz-ui': token || '' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch((prefix || '/api') + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) }).then(function (r) {
      if (r.status === 204 || r.status === 304) return null;
      return r.text().then(function (t) {
        var body; try { body = t ? JSON.parse(t) : null; } catch (e) { body = t; }
        if (!r.ok) throw new Error((body && body.message) || ('HTTP ' + r.status));
        return body;
      });
    });
  }
  function act(method, path, confirmText) {
    if (confirmText && !confirm(confirmText)) return Promise.resolve();
    return api(method, path).then(function () { refresh(); }).catch(function (e) { toast(e.message); });
  }

  var size = function (b) { if (!b && b !== 0) return ''; var u = ['B', 'KB', 'MB', 'GB', 'TB']; var i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return (i ? b.toFixed(1) : b) + ' ' + u[i]; };
  var ago = function (s) { var d = Date.now() / 1000 - s; if (d < 60) return 'just now'; if (d < 3600) return Math.floor(d / 60) + ' min ago'; if (d < 86400) return Math.floor(d / 3600) + ' h ago'; return Math.floor(d / 86400) + ' d ago'; };
  var short = function (id) { return String(id || '').replace(/^sha256:/, '').slice(0, 12); };

  var TABS = ['Containers', 'Images', 'Volumes', 'Networks', 'System', 'Settings', 'Troubleshoot'];
  var state = { tab: 'Containers', all: true, selected: null, filter: '', pane: 'logs' };
  TABS.forEach(function (t) { if (startTab && t.toLowerCase() === startTab) state.tab = t; });
  var ui = function (method, path, body) { return api(method, path, body, '/ui'); };
  var PROJECT = 'tnc.compose.project';
  var view = document.getElementById('view');

  function renderTabs() {
    var nav = document.getElementById('tabs');
    nav.textContent = '';
    TABS.forEach(function (name) {
      nav.appendChild(el('button', { text: name, class: state.tab === name ? 'active' : '', onclick: function () { state.tab = name; state.selected = null; stopDetail(); renderTabs(); refresh(); } }));
    });
  }

  function table(headers, rows, empty) {
    if (!rows.length) return el('div', { class: 'empty', text: empty });
    return el('table', null, [el('thead', null, [el('tr', null, headers.map(function (h) { return el('th', { text: h }); }))]), el('tbody', null, rows)]);
  }
  function btn(label, onclick, opts) { opts = opts || {}; return el('button', { class: 'btn' + (opts.danger ? ' danger' : ''), text: label, disabled: opts.disabled, onclick: function (e) { e.stopPropagation(); onclick(); } }); }

  /* ── containers ── */
  function containers() {
    return api('GET', '/containers/json' + (state.all ? '?all=1' : '')).then(function (list) {
      var q = state.filter.toLowerCase();
      if (q) list = list.filter(function (c) { return ((c.Names || []).join(' ') + ' ' + c.Image + ' ' + ((c.Labels || {})[PROJECT] || '')).toLowerCase().indexOf(q) !== -1; });
      var search = el('input', { class: 'search', type: 'search', placeholder: 'Search name, image or app', value: state.filter, oninput: function (e) { state.filter = e.target.value; refresh(); } });
      var bar = el('div', { class: 'toolbar' }, [
        search,
        el('label', null, [el('input', { type: 'checkbox', checked: state.all, onchange: function (e) { state.all = e.target.checked; refresh(); } }), 'show stopped']),
        el('span', { class: 'spacer' }),
        btn('Remove stopped', function () { act('POST', '/containers/prune', 'Remove every stopped container?'); }),
      ]);
      // compose apps first (grouped by project), then single containers
      list.sort(function (a, b) {
        var pa = (a.Labels || {})[PROJECT] || '\uffff', pb = (b.Labels || {})[PROJECT] || '\uffff';
        return pa < pb ? -1 : pa > pb ? 1 : (a.Names[0] < b.Names[0] ? -1 : 1);
      });
      var rows = [];
      var lastGroup = null;
      list.forEach(function (c) {
        var project = (c.Labels || {})[PROJECT] || null;
        if (project !== lastGroup) {
          lastGroup = project;
          var members = list.filter(function (x) { return ((x.Labels || {})[PROJECT] || null) === project; });
          var up = members.filter(function (x) { return x.State === 'running'; });
          rows.push(el('tr', { class: 'group' }, [
            el('td', { colspan: '5', text: project ? project + '  ·  ' + up.length + '/' + members.length + ' running' : 'Other containers' }),
            el('td', null, [project ? el('div', { class: 'actions' }, [
              btn('Start all', function () { Promise.all(members.filter(function (x) { return x.State !== 'running'; }).map(function (x) { return api('POST', '/containers/' + x.Id + '/start'); })).then(refresh).catch(function (e) { toast(e.message); }); }, { disabled: up.length === members.length }),
              btn('Stop all', function () { Promise.all(up.map(function (x) { return api('POST', '/containers/' + x.Id + '/stop'); })).then(refresh).catch(function (e) { toast(e.message); }); }, { disabled: !up.length }),
            ]) : null]),
          ]));
        }
        rows.push(containerRow(c));
      });
      function containerRow(c) {
        var name = (c.Names && c.Names[0] || '').replace(/^\//, '');
        var st = c.State;
        var ports = (c.Ports || []).filter(function (p) { return p.PublicPort; }).map(function (p) { return p.PublicPort + '→' + p.PrivatePort + (p.Type === 'udp' ? '/udp' : ''); }).join(', ');
        var id = c.Id;
        var acts = el('div', { class: 'actions' }, [
          st === 'running' ? btn('Stop', function () { act('POST', '/containers/' + id + '/stop'); }) : btn('Start', function () { act('POST', '/containers/' + id + '/start'); }, { disabled: st === 'removing' }),
          btn('Restart', function () { act('POST', '/containers/' + id + '/restart'); }, { disabled: st !== 'running' }),
          st === 'paused' ? btn('Resume', function () { act('POST', '/containers/' + id + '/unpause'); }) : btn('Pause', function () { act('POST', '/containers/' + id + '/pause'); }, { disabled: st !== 'running' }),
          btn('Remove', function () { act('DELETE', '/containers/' + id + '?force=1', 'Remove ' + name + '? Its anonymous volumes stay.'); }, { danger: true }),
        ]);
        return el('tr', { class: 'row' + (state.selected === id ? ' sel' : ''), onclick: function () { state.selected = state.selected === id ? null : id; refresh(); } }, [
          el('td', null, [el('div', { text: name }), el('div', { class: 'muted mono', text: short(id) })]),
          el('td', { class: 'mono', text: c.Image }),
          el('td', null, [el('span', { class: 'badge ' + st, text: c.Status || st })]),
          el('td', { class: 'mono', text: ports }),
          el('td', { class: 'muted', text: ago(c.Created) }),
          el('td', null, [acts]),
        ]);
      }
      var focused = document.activeElement && document.activeElement.classList.contains('search');
      view.textContent = '';
      view.appendChild(bar);
      if (focused) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); }
      view.appendChild(table(['Name', 'Image', 'Status', 'Ports', 'Created', ''], rows, 'No containers yet. Start one with: synz run -d nginx:alpine'));
      var sel = list.filter(function (c) { return c.Id === state.selected; })[0];
      if (sel) detail(sel); else stopDetail();
    });
  }

  var live = { id: null, logs: null, stats: null, term: null };
  function stopDetail() {
    if (live.logs) live.logs.abort();
    if (live.stats) clearInterval(live.stats);
    if (live.term) live.term.close();
    live = { id: null, logs: null, stats: null, term: null };
  }

  function detail(c) {
    var running = c.State === 'running';
    var key = c.Id + ':' + c.State;
    if (live.id === key && document.getElementById('detail')) { view.appendChild(document.getElementById('detail')); return; }
    stopDetail();
    live.id = key;
    var logs = el('pre', { class: 'logs', text: '' });
    var term = el('pre', { class: 'term', tabindex: '0', hidden: true });
    var logFilter = el('input', { class: 'search', type: 'search', placeholder: 'Filter log lines', oninput: function () { logs.applyFilter(logFilter.value); } });
    var seg = el('div', { class: 'seg' });
    var showPane = function (pane) {
      state.pane = pane;
      logs.hidden = pane !== 'logs'; logFilter.hidden = pane !== 'logs'; term.hidden = pane !== 'terminal';
      Array.prototype.forEach.call(seg.children, function (b) { b.className = b.getAttribute('data-pane') === pane ? 'on' : ''; });
      if (pane === 'terminal') { if (!live.term) live.term = openTerminal(c.Id, term); term.focus(); }
    };
    seg.appendChild(el('button', { text: 'Logs', 'data-pane': 'logs', onclick: function () { showPane('logs'); } }));
    if (running) seg.appendChild(el('button', { text: 'Terminal', 'data-pane': 'terminal', onclick: function () { showPane('terminal'); } }));
    var cpu = el('div', { class: 'v', text: '–' }), cpuBar = el('i'), mem = el('div', { class: 'v', text: '–' }), memBar = el('i'), net = el('div', { class: 'v', text: '–' }), pids = el('div', { class: 'v', text: '–' });
    var info = el('dl');
    var box = el('div', { class: 'detail', id: 'detail' }, [
      el('div', null, [el('div', { class: 'toolbar' }, [seg, logFilter, el('span', { class: 'muted', text: running ? 'following' : 'last 500 lines' })]), logs, term]),
      el('div', { class: 'stats' }, [
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'CPU' }), cpu, el('div', { class: 'bar' }, [cpuBar])]),
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Memory' }), mem, el('div', { class: 'bar' }, [memBar])]),
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Network in / out' }), net]),
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Processes' }), pids]),
        el('div', { class: 'stat' }, [info]),
      ]),
    ]);
    view.appendChild(box);
    showPane(running && state.pane === 'terminal' ? 'terminal' : 'logs');

    api('GET', '/containers/' + c.Id + '/json').then(function (d) {
      var add = function (k, v) { if (v) { info.appendChild(el('dt', { text: k })); info.appendChild(el('dd', { class: 'mono', text: v })); } };
      add('ID', short(d.Id));
      add('Command', [d.Path].concat(d.Args || []).join(' '));
      add('IP', d.NetworkSettings && d.NetworkSettings.IPAddress);
      add('Networks', Object.keys((d.NetworkSettings && d.NetworkSettings.Networks) || {}).join(', '));
      add('Mounts', (d.Mounts || []).map(function (m) { return (m.Name || m.Source) + ' → ' + m.Destination; }).join('\n'));
      add('Restart', d.HostConfig && d.HostConfig.RestartPolicy && d.HostConfig.RestartPolicy.Name);
      streamLogs(c.Id, !!(d.Config && d.Config.Tty), running, logs);
    }).catch(function (e) { toast(e.message); });

    if (running) {
      var tick = function () {
        api('GET', '/containers/' + c.Id + '/stats?stream=false').then(function (s) {
          if (!s || !s.cpu_stats) return;
          var cd = s.cpu_stats.cpu_usage.total_usage - ((s.precpu_stats.cpu_usage || {}).total_usage || 0);
          var sd = s.cpu_stats.system_cpu_usage - (s.precpu_stats.system_cpu_usage || 0);
          var n = s.cpu_stats.online_cpus || 1;
          var pct = sd > 0 && cd >= 0 ? cd / sd * n * 100 : 0;
          cpu.textContent = pct.toFixed(1) + ' %'; cpuBar.style.width = Math.min(100, pct / n) + '%';
          var used = s.memory_stats.usage || 0, lim = s.memory_stats.limit || 0;
          mem.textContent = size(used) + (lim ? ' / ' + size(lim) : ''); memBar.style.width = lim ? Math.min(100, used / lim * 100) + '%' : '0';
          var rx = 0, tx = 0; for (var k in (s.networks || {})) { rx += s.networks[k].rx_bytes; tx += s.networks[k].tx_bytes; }
          net.textContent = size(rx) + ' / ' + size(tx);
          pids.textContent = String((s.pids_stats && s.pids_stats.current) || s.num_procs || '–');
        }).catch(function () {});
      };
      tick();
      live.stats = setInterval(tick, 2000);
    }
  }

  // Logs: 8-byte frame headers unless the container has a TTY.
  function streamLogs(id, tty, follow, pre) {
    var ctl = new AbortController();
    live.logs = ctl;
    // every line is kept (up to 20000) so the filter can search all of them
    var all = [''], filter = '';
    var render = function () {
      var q = filter.toLowerCase();
      pre.textContent = all.filter(function (l) { return l.toLowerCase().indexOf(q) !== -1; }).join('\n');
    };
    pre.applyFilter = function (q) { filter = q; if (q) render(); else pre.textContent = all.join('\n'); pre.scrollTop = pre.scrollHeight; };
    fetch('/api/containers/' + id + '/logs?stdout=1&stderr=1&tail=500' + (follow ? '&follow=1' : ''), { headers: { 'x-synz-ui': token }, signal: ctl.signal }).then(function (r) {
      if (!r.ok || !r.body) return;
      var reader = r.body.getReader(), dec = new TextDecoder(), buf = new Uint8Array(0);
      var pendingRender = null;
      var push = function (bytes) {
        var atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
        var text = dec.decode(bytes, { stream: true });
        var parts = text.split('\n');
        all[all.length - 1] += parts[0];
        for (var i = 1; i < parts.length; i++) all.push(parts[i]);
        if (all.length > 20000) all.splice(0, all.length - 20000);
        if (filter) { if (!pendingRender) pendingRender = setTimeout(function () { pendingRender = null; render(); }, 200); return; }
        pre.appendChild(document.createTextNode(text));
        if (pre.childNodes.length > 4000) pre.removeChild(pre.firstChild);
        if (atEnd) pre.scrollTop = pre.scrollHeight;
      };
      var pump = function () {
        return reader.read().then(function (res) {
          if (res.done) return;
          if (tty) { push(res.value); return pump(); }
          var next = new Uint8Array(buf.length + res.value.length); next.set(buf); next.set(res.value, buf.length); buf = next;
          while (buf.length >= 8) {
            var len = (buf[4] << 24 >>> 0) + (buf[5] << 16) + (buf[6] << 8) + buf[7];
            if (buf.length < 8 + len) break;
            push(buf.subarray(8, 8 + len));
            buf = buf.slice(8 + len);
          }
          return pump();
        });
      };
      return pump();
    }).catch(function () {});
  }

  /*
    Terminal: a shell (TTY exec) over a WebSocket. A small line renderer:
    escape sequences are dropped, \r and backspace edit the current line.
    Enough for shells and command output; full-screen programs need ssh/exec.
  */
  function openTerminal(id, pre) {
    var sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ui/terminal?id=' + encodeURIComponent(id), ['synz-ui.' + token]);
    sock.binaryType = 'arraybuffer';
    var dec = new TextDecoder(), lines = [''], col = 0;
    var draw = function () {
      pre.textContent = lines.join('\n');
      pre.scrollTop = pre.scrollHeight;
    };
    var feed = function (text) {
      text = text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, '');
      for (var i = 0; i < text.length; i++) {
        var ch = text[i], cur = lines[lines.length - 1];
        if (ch === '\n') { lines.push(''); col = 0; }
        else if (ch === '\r') { col = 0; }
        else if (ch === '\b') { if (col > 0) col--; }
        else if (ch === '\x07') { }
        else { lines[lines.length - 1] = cur.slice(0, col) + ch + cur.slice(col + 1); col++; }
      }
      if (lines.length > 5000) lines.splice(0, lines.length - 5000);
      draw();
    };
    var resize = function () {
      var w = Math.max(20, Math.floor(pre.clientWidth / 7.6)), h = Math.max(5, Math.floor(pre.clientHeight / 18));
      if (sock.readyState === 1) sock.send(JSON.stringify({ resize: [h, w] }));
    };
    sock.onopen = function () { resize(); };
    sock.onmessage = function (e) { feed(typeof e.data === 'string' ? e.data : dec.decode(new Uint8Array(e.data), { stream: true })); };
    sock.onclose = function () { feed('\r\n[session ended]'); };
    sock.onerror = function () { toast('terminal: cannot connect'); };
    var KEYS = { Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D', Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~' };
    pre.onkeydown = function (e) {
      if (sock.readyState !== 1) return;
      var data = null;
      if (e.ctrlKey && !e.metaKey && e.key.length === 1) {
        var code = e.key.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
      } else if (KEYS[e.key]) data = KEYS[e.key];
      else if (e.key.length === 1 && !e.metaKey) data = e.key;
      if (data !== null) { e.preventDefault(); sock.send(data); }
    };
    pre.onpaste = function (e) { e.preventDefault(); var t = (e.clipboardData || window.clipboardData).getData('text'); if (t && sock.readyState === 1) sock.send(t); };
    return { close: function () { try { sock.close(); } catch (e) {} } };
  }

  /* ── settings ── */
  function settings() {
    return ui('GET', '/settings').then(function (d) {
      var s = d.settings, saved = d.saved || {}, p = s.proxy || {};
      var lines = function (a) { return (a || []).join('\n'); };
      var split = function (t) { return t.split(/[\n,]/).map(function (x) { return x.trim(); }).filter(Boolean); };
      var field = function (label, input, hint) {
        return el('label', { class: 'field' }, [el('span', { text: label }), input, hint ? el('div', { class: 'hint', text: hint }) : null]);
      };
      var input = function (value, type, attrs) { var a = attrs || {}; a.type = type || 'text'; a.value = value == null ? '' : String(value); return el('input', a); };
      var area = function (value, placeholder) { var t = el('textarea', { placeholder: placeholder }); t.value = value; return t; };
      var f = {
        autostart: el('input', { type: 'checkbox', checked: d.autostart.enabled }),
        cpus: input(s.cpus, 'number', { min: '1' }), memoryGB: input((s.memoryMB / 1024).toFixed(1).replace(/\.0$/, ''), 'number', { min: '0.5', step: '0.5' }),
        diskGB: input(s.diskGB, 'number', { min: '8' }), shares: area(lines(saved.shares), '/Users/me/projects'),
        http: input(p.http, 'text', { placeholder: 'http://proxy.corp:3128' }), https: input(p.https, 'text', { placeholder: 'http://proxy.corp:3128' }),
        noProxy: input(p.noProxy, 'text', { placeholder: '.corp, 10.0.0.0/8' }), proxyContainers: el('input', { type: 'checkbox', checked: p.containers !== false }),
        caCerts: area(lines(saved.caCerts), '/Users/me/corp-root-ca.pem'),
        mirrors: area(lines(saved.registryMirrors), 'https://mirror.gcr.io'), insecure: area(lines(saved.insecureRegistries), 'registry.lan:5000'),
        credentialStore: el('select', null, [el('option', { value: 'auto', text: 'System keychain (' + d.credentials + ')' }), el('option', { value: 'file', text: 'auth.json file (mode 0600)' })]),
      };
      f.credentialStore.value = s.credentialStore || 'auto';
      var save = function () {
        var patch = {
          autostart: f.autostart.checked,
          cpus: Number(f.cpus.value), memoryMB: Math.round(Number(f.memoryGB.value) * 1024), diskGB: Number(f.diskGB.value),
          shares: split(f.shares.value),
          proxy: { http: f.http.value.trim() || undefined, https: f.https.value.trim() || undefined, noProxy: f.noProxy.value.trim() || undefined, containers: f.proxyContainers.checked ? undefined : false },
          caCerts: split(f.caCerts.value), registryMirrors: split(f.mirrors.value), insecureRegistries: split(f.insecure.value),
          credentialStore: f.credentialStore.value,
        };
        ui('PUT', '/settings', patch).then(function () { toast('Saved. VM settings apply after "Restart Linux VM"; proxy and CA after "Restart dock".', true); refresh(); }).catch(function (e) { toast(e.message); });
      };
      var form = el('div', { class: 'form' }, [
        el('fieldset', null, [el('legend', { text: 'General' }),
          field('Start at login', f.autostart, 'Starts the engine (and the menu-bar app, if installed) when you log in.'),
          field('Logins stored in', f.credentialStore)]),
        d.platform === 'darwin' ? el('fieldset', null, [el('legend', { text: 'Linux VM' }),
          field('CPUs', f.cpus), field('Memory (GB)', f.memoryGB, 'A ceiling: macOS backs only the memory containers use.'),
          field('Disk size (GB)', f.diskGB, 'Used when the data disk is created.'),
          field('Shared folders', f.shares, 'Extra folders for bind mounts, besides your home, /tmp and /Volumes. One per line.')]) : null,
        el('fieldset', null, [el('legend', { text: 'Proxy' }),
          field('HTTP proxy', f.http), field('HTTPS proxy', f.https), field('Bypass for', f.noProxy, 'Comma-separated hosts or domains.'),
          field('Pass to containers', f.proxyContainers, 'Builds and new containers get the proxy variables (localhost becomes host.tnc.internal).'),
          d.nodeProxy ? null : el('div', { class: 'hint', text: 'This Node version ignores proxy settings: install Node 22.21+ or 24.5+.' })]),
        el('fieldset', null, [el('legend', { text: 'Registries' }),
          field('Mirrors', f.mirrors, 'Tried first for images from the public default registry. One URL per line.'),
          field('Insecure (plain HTTP)', f.insecure, 'host or host:port, one per line. localhost needs no entry.'),
          field('Extra CA certificates', f.caCerts, 'PEM files your company signs registry certificates with. One path per line.')]),
        el('div', { class: 'actions' }, [
          btn('Save', save),
          btn('Restart dock', function () { if (confirm('Restart dock? Containers keep running in the Linux VM.')) ui('POST', '/engine/restart').then(function (r) { toast(r.message, true); }).catch(function (e) { toast(e.message); }); }),
          d.platform !== 'linux' ? btn('Restart Linux VM', function () { if (confirm('Restart the Linux VM? Running containers stop.')) ui('POST', '/vm/restart').then(function (r) { toast(r.message, true); }).catch(function (e) { toast(e.message); }); }) : null,
        ]),
      ]);
      view.textContent = '';
      view.appendChild(form);
    });
  }

  /* ── troubleshoot ── */
  function troubleshoot() {
    return ui('GET', '/log').then(function (d) {
      var pre = el('pre', { class: 'logs', text: d.log || '(empty)' });
      var confirmBox = el('input', { class: 'search', type: 'text', placeholder: 'type reset to confirm' });
      view.textContent = '';
      view.appendChild(el('div', { class: 'grid' }, [
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Diagnostics' }), el('p', { class: 'muted', text: 'A .tar.gz with versions, settings, the container list and recent logs, for a bug report. No logins or secrets.' }),
          btn('Create bundle', function () { ui('POST', '/diagnose').then(function (r) { toast('Saved: ' + r.file, true); }).catch(function (e) { toast(e.message); }); })]),
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Clean up' }), el('p', { class: 'muted', text: 'Stopped containers, unused networks, untagged images. Volumes are kept.' }),
          btn('Clean up', function () {
            if (!confirm('Remove stopped containers, unused networks and untagged images?')) return;
            Promise.all([api('POST', '/containers/prune'), api('POST', '/networks/prune'), api('POST', '/images/prune')]).then(function () { toast('Cleaned up', true); }).catch(function (e) { toast(e.message); });
          })]),
        el('div', { class: 'stat' }, [el('div', { class: 'k', text: 'Reset to factory defaults' }), el('p', { class: 'muted', text: 'Deletes ALL containers, images, volumes and the VM disk. Settings and logins are kept.' }),
          el('div', { class: 'actions' }, [confirmBox, btn('Reset', function () { ui('POST', '/reset', { confirm: confirmBox.value.trim() }).then(function (r) { toast(r.message, true); }).catch(function (e) { toast(e.message); }); }, { danger: true })])]),
      ]));
      view.appendChild(el('div', { class: 'toolbar', style: 'margin-top:14px' }, [el('strong', { text: 'Engine log' }), el('span', { class: 'muted', text: 'last 400 lines' })]));
      view.appendChild(pre);
      pre.scrollTop = pre.scrollHeight;
    });
  }

  /* ── images, volumes, networks, system ── */
  function images() {
    return api('GET', '/images/json').then(function (list) {
      var rows = list.map(function (i) {
        var tags = (i.RepoTags || []).filter(function (t) { return t !== '<none>:<none>'; });
        var ref = tags[0] || i.Id;
        return el('tr', null, [
          el('td', { class: 'mono', text: tags.join(', ') || '<untagged>' }),
          el('td', { class: 'mono muted', text: short(i.Id) }),
          el('td', { text: size(i.Size) }),
          el('td', { text: String(i.Containers > 0 ? i.Containers : '') }),
          el('td', { class: 'muted', text: ago(i.Created) }),
          el('td', null, [btn('Remove', function () { act('DELETE', '/images/' + encodeURIComponent(ref), 'Remove image ' + ref + '?'); }, { danger: true })]),
        ]);
      });
      view.textContent = '';
      view.appendChild(el('div', { class: 'toolbar' }, [el('span', { class: 'spacer' }), btn('Remove untagged', function () { act('POST', '/images/prune', 'Remove every untagged image no container uses?'); })]));
      view.appendChild(table(['Image', 'ID', 'Size', 'In use', 'Created', ''], rows, 'No images yet.'));
    });
  }

  function volumes() {
    return api('GET', '/volumes').then(function (d) {
      var rows = (d.Volumes || []).map(function (v) {
        var labels = Object.keys(v.Labels || {}).map(function (k) { return k + '=' + v.Labels[k]; }).join(', ');
        return el('tr', null, [
          el('td', { class: 'mono', text: v.Name }),
          el('td', { class: 'muted', text: labels }),
          el('td', { class: 'mono muted', text: v.Mountpoint }),
          el('td', null, [btn('Remove', function () { act('DELETE', '/volumes/' + encodeURIComponent(v.Name), 'Remove volume ' + v.Name + ' and all its data?'); }, { danger: true })]),
        ]);
      });
      view.textContent = '';
      view.appendChild(el('div', { class: 'toolbar' }, [el('span', { class: 'spacer' }), btn('Remove unused', function () { act('POST', '/volumes/prune', 'Remove every volume no container uses, with its data?'); })]));
      view.appendChild(table(['Volume', 'Labels', 'Where', ''], rows, 'No volumes.'));
    });
  }

  function networks() {
    return api('GET', '/networks').then(function (list) {
      var rows = list.map(function (n) {
        var cfg = (n.IPAM && n.IPAM.Config && n.IPAM.Config[0]) || {};
        var builtin = ['bridge', 'host', 'none'].indexOf(n.Name) !== -1;
        return el('tr', null, [
          el('td', { class: 'mono', text: n.Name }),
          el('td', { text: n.Driver }),
          el('td', { class: 'mono muted', text: cfg.Subnet || '' }),
          el('td', { text: String(Object.keys(n.Containers || {}).length || '') }),
          el('td', null, [builtin ? null : btn('Remove', function () { act('DELETE', '/networks/' + encodeURIComponent(n.Id), 'Remove network ' + n.Name + '?'); }, { danger: true })]),
        ]);
      });
      view.textContent = '';
      view.appendChild(table(['Network', 'Driver', 'Subnet', 'Containers', ''], rows, 'No networks.'));
    });
  }

  function system() {
    return Promise.all([api('GET', '/version'), api('GET', '/info'), api('GET', '/system/df')]).then(function (r) {
      var v = r[0] || {}, i = r[1] || {}, df = r[2] || {};
      var vols = (df.Volumes || []).reduce(function (a, x) { return a + ((x.UsageData && x.UsageData.Size > 0) ? x.UsageData.Size : 0); }, 0);
      var cache = (df.BuildCache || []).reduce(function (a, x) { return a + (x.Size || 0); }, 0);
      var tile = function (k, val) { return el('div', { class: 'stat' }, [el('div', { class: 'k', text: k }), el('div', { class: 'v', text: val })]); };
      view.textContent = '';
      view.appendChild(el('div', { class: 'grid' }, [
        tile('Engine', 'dock ' + (v.Version || '')),
        tile('API', v.ApiVersion || ''),
        tile('Linux kernel', i.KernelVersion || v.KernelVersion || ''),
        tile('CPUs / memory', (i.NCPU || '–') + ' / ' + size(i.MemTotal)),
        tile('Containers', (i.ContainersRunning || 0) + ' running of ' + (i.Containers || 0)),
        tile('Images', (i.Images || 0) + ' · ' + size(df.LayersSize)),
        tile('Volumes', String((df.Volumes || []).length) + (vols ? ' · ' + size(vols) : '')),
        tile('Build cache', size(cache)),
      ]));
    });
  }

  var VIEWS = { Containers: containers, Images: images, Volumes: volumes, Networks: networks, System: system, Settings: settings, Troubleshoot: troubleshoot };
  var pending = null;
  function refresh(fromEvent) {
    // forms are not redrawn by engine events (that would drop what is being typed)
    if (fromEvent === true && (state.tab === 'Settings' || state.tab === 'Troubleshoot')) return;
    clearTimeout(pending);
    pending = setTimeout(function () { VIEWS[state.tab]().catch(function (e) { toast(e.message); }); }, 60);
  }

  // Live updates: re-render on engine events (reconnects if the stream ends).
  function events() {
    fetch('/api/events', { headers: { 'x-synz-ui': token } }).then(function (r) {
      if (!r.ok || !r.body) throw new Error('events');
      var reader = r.body.getReader();
      var pump = function () { return reader.read().then(function (res) { if (res.done) throw new Error('ended'); refresh(true); return pump(); }); };
      return pump();
    }).catch(function () { setTimeout(events, 3000); });
  }

  if (!token) { document.getElementById('locked').hidden = false; document.getElementById('tabs').hidden = true; view.parentNode.hidden = true; return; }
  api('GET', '/version').then(function (v) {
    document.getElementById('dot').className = 'dot on';
    document.getElementById('meta').textContent = 'dock ' + v.Version + ' · API ' + v.ApiVersion + ' · ' + (v.Os || '') + '/' + (v.Arch || '');
  }).catch(function (e) { document.getElementById('meta').textContent = e.message; });
  renderTabs();
  refresh();
  events();
})();
</script>
</body>
</html>
`;

module.exports = { PAGE };
