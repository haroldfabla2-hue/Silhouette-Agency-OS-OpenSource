// Positive/negative control for the guard, run by run.sh in the SAME container with the SAME --import flag, BEFORE the product process.
// It must show the guard blocks a local-model specifier and the ollama port, records them, and does not block ordinary modules. Real node, no doubles.
import fs from 'node:fs';
import net from 'node:net';
const marker = process.env.SILHOUETTE_S7_DENY_MARKER;
let ok = true; const say = (n, v, d = '') => { console.log(`S7-GUARD-CONTROL ${v ? 'PASS' : 'FAIL'} ${n} ${d}`); if (!v) ok = false; };
let code1 = null; try { await import('@xenova/transformers'); } catch (e) { code1 = e.code ?? String(e.message).slice(0, 60); }
say('import of the local-model runtime is refused with LOCAL_MODEL_LOAD_BLOCKED', code1 === 'LOCAL_MODEL_LOAD_BLOCKED', code1);
let code2 = null; try { await import('onnxruntime-node'); } catch (e) { code2 = e.code ?? String(e.message).slice(0, 60); }
say('import of onnxruntime is refused', code2 === 'LOCAL_MODEL_LOAD_BLOCKED', code2);
let code3 = null; try { net.connect(11434, '127.0.0.1'); } catch (e) { code3 = e.code; }
say('connection to the local model server port is refused', code3 === 'LOCAL_MODEL_NET_BLOCKED', code3);
let code4 = null; try { await fetch('http://127.0.0.1:11434/api/tags'); code4 = 'reached'; } catch (e) { code4 = e?.cause?.code ?? e?.code ?? String(e?.message).slice(0, 40); }
say('fetch to the local model server port is refused', code4 === 'LOCAL_MODEL_NET_BLOCKED', code4);
let fine = false; try { await import('node:path'); await import('ollama'); fine = true; } catch (e) { fine = false; say('ordinary modules (node:path, ollama client) are NOT blocked', false, String(e.message).slice(0, 80)); }
if (fine) say('ordinary modules (node:path, ollama client) are NOT blocked', true);
const lines = fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean);
say('every refused attempt was recorded (at least 2 module and 2 net lines; a retry by the runtime cannot turn this control red) in the marker', lines.filter(l => l.startsWith('MODULE ')).length >= 2 && lines.filter(l => l.startsWith('NET ')).length >= 2, JSON.stringify(lines.map(l => l.split(' ').slice(0, 2).join(' '))));
fs.writeFileSync(marker, '');   // the product run starts with an empty marker
process.exit(ok ? 0 : 1);
