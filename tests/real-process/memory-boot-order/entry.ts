// Real-loader discriminant (PREPARED, NOT RUN). Built with vite SSR like production and run with native node ESM, importing the SAME two
// modules server/index.ts imports first (./app, then narrativeService), WITHOUT app.listen and WITHOUT initializeBackendServices.
// Providers OFF, no keys. Whether importing app opens any external service has NOT been verified: run.sh refuses to run outside a
// network-less, non-root contained runner. Question: does the identity seed store (consciousnessEngine constructor, during import) end as a
// persisted pending row with an explicit reason (not TypeError, not NOT_READY)?
import '../../../server/app';
import '../../../services/narrativeService';
import { continuum } from '../../../services/continuumMemory';
import { embeddingResolverRegistered, probeEmbeddingProvider } from '../../../services/embeddingResolverPort';
import { lancedbService } from '../../../services/lancedbService';
async function main() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && continuum.getEmbeddingPathStatus().pendingWrites < 1) await new Promise(r => setTimeout(r, 100));
  const pending = await lancedbService.pendingEmbeddings(1000);
  console.log('BOOT-ORDER-RESULT ' + JSON.stringify({ registered: embeddingResolverRegistered(), probe: probeEmbeddingProvider(), path: continuum.getEmbeddingPathStatus(), pendingReasons: pending.map(n => n.embeddingPending?.reason ?? null) }));
  process.exit(0);
}
main();
