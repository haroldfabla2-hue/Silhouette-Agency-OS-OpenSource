// Preloaded with `node --import` (S7 only). Registers the resolve hook and denies connections to a local model server (ollama port 11434) and to
// model hubs. Records every attempt in $SILHOUETTE_S7_DENY_MARKER and throws a clear error. No module, socket or result is faked.
import { register } from 'node:module';
import net from 'node:net';
import fs from 'node:fs';
if (!process.env.SILHOUETTE_S7_DENY_MARKER) throw new Error('S7 deny guard needs SILHOUETTE_S7_DENY_MARKER');
register('./deny-hooks.mjs', import.meta.url);
const orig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let port, host;
  // net.connect passes the already-normalized array [options, cb] as the first argument; direct callers pass (options) or (port, host).
  const a0 = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (a0 && typeof a0 === 'object') { port = Number(a0.port); host = String(a0.host ?? ''); }
  else { port = Number(a0); host = typeof args[1] === 'string' ? args[1] : ''; }
  if (port === 11434 || /huggingface|(^|\.)hf\.co$/i.test(host)) {
    try { fs.appendFileSync(process.env.SILHOUETTE_S7_DENY_MARKER, `NET ${host}:${port}\n`); } catch { /* ignore */ }
    const e = new Error(`LOCAL_MODEL_NET_BLOCKED: ${host}:${port}`); e.code = 'LOCAL_MODEL_NET_BLOCKED'; throw e;
  }
  return orig.apply(this, args);
};
