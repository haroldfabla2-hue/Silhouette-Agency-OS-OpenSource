// S9 real-process delete log: TWO real processes delete from ONE shared LanceDB store that initially has NO delete-log table, started so that their first delete overlaps
// (both wait on a go file). PREPARED, NOT RUN. Built with vite SSR like S8 and run with native node ESM by run.sh. Real LanceDB, NO vectors, NO provider, NO network, no Redis.
// WHAT THIS CAN SHOW: both processes get `true` from every deleteNode, no process reports a delete-log incident or error line, the log holds exactly one durable row per deleted id
// (read through a third, separate process), and every canonical row is gone. WHAT IT CANNOT SHOW (not claimed): that the createTable race is actually hit (the processes overlap
// but no instruction-level interleaving is forced; the run records whether both saw the table missing), power loss, ANN, vectors, recall, versioned cleanup, a product contract for
// several simultaneous server processes (none is claimed: a failure here is a finding). No doubles, no injected functions, no fabricated vectors.
import fs from 'fs';
import path from 'path';

const PHASE = process.argv[2];   // 'seed' | 'deleter' | 'verify'
const DIR = process.env.SILHOUETTE_LANCEDB_PATH || '';
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const captured: string[] = [];
for (const m of ['log', 'warn', 'error', 'info'] as const) {
  const orig = (console as any)[m].bind(console);
  (console as any)[m] = (...a: any[]) => { try { captured.push(a.map(x => (typeof x === 'string' ? x : String(x))).join(' ')); } catch { /* observation only */ } orig(...a); };
}
const verdicts: Array<{ check: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  verdicts.push({ check: name, ok });
  let d = ''; try { d = detail === undefined ? '' : ' ' + JSON.stringify(detail); } catch { d = ' [unserializable]'; }
  console.log(`S9-CHECK ${PHASE} ${ok ? 'PASS' : 'FAIL'} ${name}${d}`);
}
const node = (id: string): any => ({ id, content: `s9-synthetic-${id} memoria sintetica de prueba, sin datos personales`, originalContent: `s9-synthetic-${id} memoria sintetica de prueba, sin datos personales`, timestamp: Date.now(), tier: 'DEEP', importance: 0.5, tags: ['s9-own'], accessCount: 0, lastAccess: Date.now() });
const INCIDENT_RE = /delete log could not be written|continuum-delete-log-failed|could not record the delete-log incident/;

async function main() {
  if (!DIR || !['seed', 'deleter', 'verify'].includes(PHASE)) { console.log('S9-FAIL bad phase or missing SILHOUETTE_LANCEDB_PATH'); process.exit(2); }
  const { LanceDbService } = await import('../../../services/lancedbService');
  const db: any = new LanceDbService(DIR);
  const lance: any = await import('@lancedb/lancedb');
  if (PHASE === 'seed') {
    const ids = process.argv.slice(3);
    for (const id of ids) await db.store(node(id));
    const names: string[] = await (await lance.connect(DIR)).tableNames();
    check('seed: canonical table exists and the delete-log table does NOT exist yet', names.includes('memory_records_v2') && !names.includes('memory_delete_log'), { names });
  } else if (PHASE === 'deleter') {
    const tag = process.argv[3]; const goFile = process.argv[4]; const readyFile = process.argv[5]; const ids = process.argv.slice(6);
    fs.writeFileSync(readyFile, 'READY ' + tag + ' pid=' + process.pid + '\n');
    for (let i = 0; i < 400 && !fs.existsSync(goFile); i++) await sleep(50);
    check('deleter: go signal received', fs.existsSync(goFile));
    const sawMissing = !(await (await lance.connect(DIR)).tableNames()).includes('memory_delete_log');
    console.log(`S9-INFO deleter ${tag} log table missing at start of deletes: ${sawMissing}`);
    const results: boolean[] = [];
    for (const id of ids) results.push(await db.deleteNode(id));
    check('deleter: every deleteNode returned true', results.length === ids.length && results.every(r => r === true), { results });
    check('deleter: no delete-log incident or error line in this process', !captured.some(l => INCIDENT_RE.test(l)));
    // Reported, never required and never faked: whether THIS process lost the createTable race and recovered by reopening.
    console.log(`S9-INFO deleter ${tag} createTable race observed (reopen branch taken): ${db.deleteLogReopened > 0} reopenCount=${db.deleteLogReopened}`);
  } else {
    const ids = process.argv.slice(3);
    const conn = await lance.connect(DIR);
    const names: string[] = await conn.tableNames();
    check('verify: the delete-log table exists', names.includes('memory_delete_log'));
    const rows: any[] = names.includes('memory_delete_log') ? await (await conn.openTable('memory_delete_log')).query().toArray() : [];
    const logged = rows.map(r => r.id).sort();
    check('verify: exactly one durable log row per deleted id (no loss, no duplicate)', JSON.stringify(logged) === JSON.stringify([...ids].sort()), { rows: rows.length, expected: ids.length });
    check('verify: log rows carry no memory text', !JSON.stringify(rows).includes('s9-synthetic'));
    const left: any[] = await (await conn.openTable('memory_records_v2')).query().select(['id']).toArray();
    check('verify: no canonical row of these ids is left', left.filter(r => ids.includes(r.id)).length === 0, { left: left.length });
  }
  const failed = verdicts.filter(v => !v.ok).map(v => v.check);
  console.log('S9-RESULT ' + JSON.stringify({ phase: PHASE, verdict: failed.length === 0 ? 'PASS' : 'FAIL', checks: verdicts.length, failed }));
  process.exit(failed.length === 0 ? 0 : 1);
}
main().catch((e: any) => { console.log('S9-FAIL main threw: ' + String(e?.stack ?? e).slice(0, 600)); console.log('S9-RESULT ' + JSON.stringify({ phase: PHASE, verdict: 'FAIL', checks: verdicts.length, failed: ['main threw'] })); process.exit(1); });
