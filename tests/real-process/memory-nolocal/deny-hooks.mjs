// Independent containment for S7 (resolve hook, runs in the loader thread). It does NOT replace or simulate any module: a denied specifier is refused
// BEFORE anything is loaded, the attempt is appended to the marker file, and the importer receives a clear error (code LOCAL_MODEL_LOAD_BLOCKED).
// Nothing here depends on the product code or on a product variable. Local-model runtimes only; 'ollama' (an HTTP client) is NOT denied here
// because it is imported statically by the product graph; connections to the local ollama port are denied separately (deny-register.mjs).
import fs from 'node:fs';
const DENY = /^(@xenova\/|@huggingface\/|onnxruntime-|node-llama-cpp|@tensorflow\/)/;
export async function resolve(specifier, context, nextResolve) {
  if (DENY.test(specifier)) {
    try { fs.appendFileSync(process.env.SILHOUETTE_S7_DENY_MARKER, `MODULE ${specifier} from ${String(context.parentURL || '').split('/').slice(-2).join('/')}\n`); } catch { /* marker failure must not hide the block */ }
    const e = new Error(`LOCAL_MODEL_LOAD_BLOCKED: ${specifier}`); e.code = 'LOCAL_MODEL_LOAD_BLOCKED'; throw e;
  }
  return nextResolve(specifier, context);
}
