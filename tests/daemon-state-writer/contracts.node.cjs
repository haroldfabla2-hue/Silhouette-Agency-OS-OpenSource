// SOURCE-ONLY, NOT RUN. Real package ESM and actual filesystem, no mocks.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'../..');
async function Writer(){
 const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
 assert.equal(pkg.type,'module','must run within exact real repository ESM package');
 const actual=await import(pathToFileURL(path.join(root,'services/daemon/serializedStateWriter.js')).href);
 assert.equal(typeof actual.SerializedStateWriter,'function');return actual.SerializedStateWriter;
}
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
async function directory(fn){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'daemon-writer-'));try{await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}}

test('real ESM import and concurrent snapshots resolve FIFO, exact last bytes',()=>directory(async dir=>{
 const Class=await Writer(),file=path.join(dir,'state.json'),writer=new Class(file),observed=[];
 const payloads=Array.from({length:32},(_,i)=>JSON.stringify({sequence:i+1,value:String(i).repeat(65536)}));
 const operations=payloads.map(p=>writer.write(p).then(r=>{observed.push(r.sequence);return r}));
 const receipts=await Promise.all(operations);
 assert.deepEqual(observed,Array.from({length:32},(_,i)=>i+1),'observed completion order, not Promise.all input order');
 receipts.forEach((r,i)=>{assert.equal(r.sha256,hash(payloads[i]));assert.equal(r.fileSynced,true);assert.equal(r.directorySynced,true)});
 assert.equal(await fs.readFile(file,'utf8'),payloads.at(-1));
 assert.deepEqual(await writer.flush(),{kind:'DAEMON_STATE_PREFIX_DURABLE',upToSequence:32,admissionStillOpen:true,persistenceDebt:false,recovery:null});
 assert.deepEqual(await fs.readdir(dir),['state.json']);
}));

test('queued real failures do not disable later recovery or erase prior debt',()=>directory(async dir=>{
 const Class=await Writer(),file=path.join(dir,'missing','state.json'),writer=new Class(file);
 const outcomes=await Promise.allSettled(['one','two','three'].map(p=>writer.write(p)));
 assert.ok(outcomes.every(r=>r.status==='rejected'&&r.reason.stage==='OPEN_EXCLUSIVE'&&r.reason.cause.code==='ENOENT'));
 assert.equal(writer.status().accepted,3);assert.equal(writer.status().failureCount,3);assert.equal(writer.status().latestDurableSequence,0);assert.equal(writer.status().persistenceDebt,true);
 await fs.mkdir(path.dirname(file));const recovered=await writer.write('LATEST-RECOVERED-STATE');
 assert.equal(recovered.sequence,4);assert.equal(await fs.readFile(file,'utf8'),'LATEST-RECOVERED-STATE');
 assert.equal(writer.status().latestDurableSequence,4);assert.equal(writer.status().failureCount,3);assert.equal(writer.status().persistenceDebt,true);
 await assert.rejects(writer.flush(),e=>e.upToSequence===4&&e.firstFailedSequence===1);
}));

test('real rename failure preserves anchor and pending bytes, next real save can recover',()=>directory(async dir=>{
 const Class=await Writer(),file=path.join(dir,'state.json');await fs.mkdir(file);await fs.writeFile(path.join(file,'anchor'),'KEEP');
 const writer=new Class(file);let failure;await assert.rejects(writer.write('FAILED-PAYLOAD'),e=>{failure=e;return e.stage==='RENAME'&&!e.renameCompleted});
 assert.equal(await fs.readFile(path.join(file,'anchor'),'utf8'),'KEEP');assert.equal(await fs.readFile(failure.retainedTemporary,'utf8'),'FAILED-PAYLOAD');
 await fs.rm(file,{recursive:true});await writer.write('RECOVERED');assert.equal(await fs.readFile(file,'utf8'),'RECOVERED');
 assert.equal(await fs.readFile(failure.retainedTemporary,'utf8'),'FAILED-PAYLOAD');await assert.rejects(writer.flush(),e=>e.firstFailedSequence===1);
}));

test('flush captures prefix before later accepted writes and never claims entire writer settled',()=>directory(async dir=>{
 const Class=await Writer(),file=path.join(dir,'state.json'),writer=new Class(file);
 const first=writer.write('FIRST');const prefix=writer.flush();const later=writer.write('LATER'.repeat(1024*1024));
 const receipt=await prefix;assert.deepEqual(receipt,{kind:'DAEMON_STATE_PREFIX_DURABLE',upToSequence:1,admissionStillOpen:true,persistenceDebt:false,recovery:null});
 await Promise.all([first,later]);assert.equal((await writer.flush()).upToSequence,2);assert.equal(writer.status().latestDurableSequence,2);
}));

test('actual final symlink replaced without changing pointed-to bytes',()=>directory(async dir=>{
 const Class=await Writer(),outside=path.join(dir,'other.json'),file=path.join(dir,'state.json');await fs.writeFile(outside,'PRESERVE');await fs.symlink(outside,file);
 const writer=new Class(file);await writer.write('{"tasks":{}}');assert.equal(await fs.readFile(outside,'utf8'),'PRESERVE');assert.equal((await fs.lstat(file)).isSymbolicLink(),false);
}));

async function Owner(){return (await import(pathToFileURL(path.join(root,'services/daemon/daemonStateOwner.js')).href)).DaemonStateOwner;}
function aggregate(value){return JSON.stringify({schemaVersion:1,roster:['one'],tasks:{one:{lastRun:1,runCount:value,errCount:0}},updatedAt:Date.now()});}

test('joined real state callback, full captured aggregate and readback settle debt without erasing history',()=>directory(async dir=>{
 const Class=await Writer(),Own=await Owner(),owner=new Own(),file=path.join(dir,'missing','state.json'),writer=new Class(file);
 await assert.rejects(writer.write(aggregate(0)));await fs.mkdir(path.dirname(file));
 let state=0;
 const accepted=owner.run(async()=>{await fs.writeFile(path.join(dir,'public-activity'),'REAL-WRITE');state=7;owner.changed();});
 owner.close();await owner.settle();await accepted;
 const custody=owner.custody(()=>aggregate(state));const receipt=await writer.recoverAggregate(custody);
 assert.equal(receipt.coveredThroughSequence,1);assert.equal(receipt.recoverySequence,2);assert.equal(receipt.readbackVerified,true);assert.equal(receipt.historyErased,false);
 assert.equal(JSON.parse(await fs.readFile(file,'utf8')).tasks.one.runCount,7);
 assert.equal(writer.status().failureCount,1);assert.equal(writer.status().firstFailedSequence,1);assert.equal(writer.status().persistenceDebt,false);
 assert.equal((await writer.flush()).recovery.sha256,receipt.sha256);
}));

test('new write invalidates in-flight recovery watermark, later explicit recovery may settle',()=>directory(async dir=>{
 const Class=await Writer(),Own=await Owner(),owner=new Own(),file=path.join(dir,'state.json'),writer=new Class(file);
 owner.close();await owner.settle();const custody=owner.custody(()=>aggregate(1));
 const recovery=writer.recoverAggregate(custody);const later=writer.write(aggregate(2));
 await assert.rejects(recovery,{message:'DAEMON_STATE_RECOVERY_WATERMARK_CHANGED'});await later;
 assert.equal(writer.status().persistenceDebt,true);await assert.rejects(writer.flush());
 const retry=await writer.recoverAggregate(owner.custody(()=>aggregate(2)));
 assert.equal(retry.readbackVerified,true);assert.equal(writer.status().persistenceDebt,false);
}));

test('reopen or state mutation invalidates old custody and previous settlement',()=>directory(async dir=>{
 const Class=await Writer(),Own=await Owner(),owner=new Own(),file=path.join(dir,'state.json'),writer=new Class(file);
 owner.close();await owner.settle();const old=owner.custody(()=>aggregate(1));
 await writer.recoverAggregate(old);owner.reopen();
 assert.equal(writer.status().settlement,null);assert.equal(writer.status().persistenceDebt,false,'no historical write failures in this case');
 owner.close();await owner.settle();await assert.rejects(writer.recoverAggregate(old),{message:'DAEMON_STATE_CUSTODY_CHANGED'});
 const fresh=owner.custody(()=>aggregate(2));owner.changed();await assert.rejects(writer.recoverAggregate(fresh),{message:'DAEMON_STATE_CUSTODY_CHANGED'});
}));

test('durable prefix remains valid when a later real rename failure occurs',()=>directory(async dir=>{
 const Class=await Writer(),file=path.join(dir,'state.json'),writer=new Class(file);
 await writer.write('PREFIX');const prefix=writer.flush();
 // Later real failure has no fake syscall interception: replace public fixture target with directory.
 await fs.unlink(file);await fs.mkdir(file);await fs.writeFile(path.join(file,'anchor'),'KEEP');
 const failed=writer.write('LATER');await assert.rejects(failed,e=>e.stage==='RENAME');
 assert.equal((await prefix).upToSequence,1);assert.equal((await prefix).recovery,null);
 assert.equal(writer.status().persistenceDebt,true);await assert.rejects(writer.flush());
}));

test('recovered prefix proof survives later accepted successful write, current debt does not',()=>directory(async dir=>{
 const Class=await Writer(),Own=await Owner(),owner=new Own(),file=path.join(dir,'missing','state.json'),writer=new Class(file);
 await assert.rejects(writer.write(aggregate(0)));await fs.mkdir(path.dirname(file));owner.close();await owner.settle();
 const recovery=await writer.recoverAggregate(owner.custody(()=>aggregate(1)));
 const prefix=writer.flush();const later=writer.write(aggregate(2));
 assert.equal(writer.status().persistenceDebt,true);const historical=await prefix;await later;
 assert.equal(historical.upToSequence,recovery.recoverySequence);assert.equal(historical.recovery.sha256,recovery.sha256);
 assert.equal(writer.status().settlement,null);await assert.rejects(writer.flush());
}));

test('recovered prefix proof survives later real rename failure outside its watermark',()=>directory(async dir=>{
 const Class=await Writer(),Own=await Owner(),owner=new Own(),file=path.join(dir,'missing','state.json'),writer=new Class(file);
 await assert.rejects(writer.write(aggregate(0)));await fs.mkdir(path.dirname(file));owner.close();await owner.settle();
 const recovery=await writer.recoverAggregate(owner.custody(()=>aggregate(1)));
 const prefix=writer.flush();await fs.unlink(file);await fs.mkdir(file);await fs.writeFile(path.join(file,'anchor'),'KEEP');
 const later=writer.write(aggregate(2));await assert.rejects(later,e=>e.stage==='RENAME');
 const historical=await prefix;assert.equal(historical.upToSequence,recovery.recoverySequence);assert.equal(historical.recovery.historyErased,false);
 assert.equal(writer.status().failureCount,2);assert.equal(writer.status().persistenceDebt,true);await assert.rejects(writer.flush());
}));
