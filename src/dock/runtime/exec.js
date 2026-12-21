/*
  src/dock/runtime/exec.js — run a command inside a container via the engine API.
*/

'use strict';

const fs = require('fs');
const { demuxer, enc } = require('../cli/api');

/*
  Runs argv in container name (as user, if given). stdinFile (optional) is
  streamed to its stdin; stdout goes to outFile (optional). Resolves to { code, stderr }.
*/
async function execIn(api, name, argv, { stdinFile = null, outFile = null, user = null } = {}) {
  const { Id } = await api.json('POST', `/containers/${enc(name)}/exec`, {
    Cmd: argv,
    AttachStdin: !!stdinFile,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    ...(user ? { User: user } : {}),
  });
  const { socket } = await api.hijack(`/exec/${Id}/start`, { Detach: false, Tty: false });
  const out = outFile ? fs.createWriteStream(outFile) : null;
  let stderr = '';
  const feed = demuxer(d => { if (out) out.write(d); }, d => { if (stderr.length < 8192) stderr += d; });
  await new Promise((resolve, reject) => {
    socket.on('data', feed);
    socket.on('end', resolve);
    socket.on('close', resolve);
    socket.on('error', reject);
    if (stdinFile) {
      const input = fs.createReadStream(stdinFile);
      input.on('error', reject);
      input.on('data', c => socket.write(c));
      input.on('end', () => socket.end());
    }
  });
  if (out) await new Promise(r => out.end(r));
  const info = await api.json('GET', `/exec/${Id}/json`);
  return { code: info.ExitCode ?? 0, stderr: stderr.trim() };
}

module.exports = { execIn };
