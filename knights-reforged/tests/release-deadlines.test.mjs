import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backupDumpWindowMs,checkGrantExpiry,checkRequest,copyName,protocol,recoveryObservationMs,releaseBudget,reportDeadline,requestLifetimeMs} from '../deployment/release/protocol.mjs';
import {getFile,getReport,putReport} from '../deployment/release/transfer.mjs';

const epoch=Date.parse('2050-01-01T00:00:00Z'),origin='https://recovery.fixture.invalid',object=origin+'/object';
const iso=value=>new Date(value).toISOString();
const signingDate=value=>iso(value).replace(/[-:]|[.]\d{3}/g,'');
function grant(at=epoch,duration=releaseBudget.grantSeconds){
 const url=new URL(object);
 for(const [key,value]of Object.entries({'X-Amz-Date':signingDate(at),'X-Amz-Expires':String(duration),
  'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Signature':'a'.repeat(64),'X-Amz-SignedHeaders':'host;if-none-match'}))url.searchParams.set(key,value);
 return url.href;
}
function request(mode='prepare',lifetime=requestLifetimeMs(mode),url=grant()){
 const jobId='gh_123_1_'+'a'.repeat(32),ids=Array.from({length:4},(_,i)=>String(i+1).repeat(8)+'-1111-4111-8111-111111111111');
 return {protocol,mode,jobId,sha:'e'.repeat(40),candidateDigest:'d'.repeat(64),projectId:ids[0],environmentId:ids[1],
  gameServiceId:ids[2],workerServiceId:ids[3],createdAt:iso(epoch),expiresAt:iso(epoch+lifetime),copy:copyName(jobId),
  sourceHost:'source.railway.internal',restoreHost:'restore.railway.internal',sourceDatabase:'railway',
  origin:'https://realm.fixture.invalid',backupOrigin:origin,backupRecipient:'age1'+'a'.repeat(58),
  urls:{reportPut:url,backupPut:url,backupGet:url}};
}

test('recovery stage limits fit before the two-minute reserve and the signed grant expires later',()=>{
 assert.equal(releaseBudget.preparationMs,1080000);
 assert.equal(backupDumpWindowMs,720000);
 assert.equal(releaseBudget.preparationMs-backupDumpWindowMs,360000);
 assert.equal(recoveryObservationMs,2850000);
 assert.equal(requestLifetimeMs('prepare'),2970000);
 assert.equal(requestLifetimeMs('verify'),1200000);
 assert.equal(releaseBudget.grantSeconds,3600);
 assert.equal(reportDeadline(request()),epoch+recoveryObservationMs);
 assert.equal(checkRequest(request(),{now:epoch}).mode,'prepare');
 assert.equal(checkRequest(request('verify'),{now:epoch}).mode,'verify');
});

test('a latest-issued request fits its worker grants and controller export needs a fresh grant',()=>{
 const issued=epoch+releaseBudget.controllerSetupMs,expiresAt=issued+requestLifetimeMs('prepare');
 const oldGrant=grant(epoch),url=new URL(oldGrant);
 const lateRequest={...request('prepare',requestLifetimeMs('prepare'),oldGrant),createdAt:iso(issued),expiresAt:iso(expiresAt)};
 assert.equal(releaseBudget.grantSeconds*1000-(expiresAt-epoch),450000);
 assert.doesNotThrow(()=>checkRequest(lateRequest,{now:issued}));
 assert.throws(()=>checkGrantExpiry(oldGrant,expiresAt+450001),/cover the request lifetime/);
 const exportStart=reportDeadline(lateRequest),exportEnd=exportStart+releaseBudget.controllerExportMs;
 assert.throws(()=>checkGrantExpiry(url,exportEnd),/cover the request lifetime/);
 assert.doesNotThrow(()=>checkGrantExpiry(grant(exportStart),exportEnd));
 assert.throws(()=>checkGrantExpiry(grant(exportStart,releaseBudget.controllerExportMs/1000-1),exportEnd),/cover the request lifetime/);
});

test('protected GitHub step and job caps retain explicit headroom around the recovery clock',async()=>{
 const workflow=await readFile(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 const release=workflow.slice(workflow.indexOf('\n  release:\n'));
 const job=/^    timeout-minutes: (\d+)$/m.exec(release);
 const steps=release.split(/(?=^      - )/m).slice(1);
 const stepMinutes=steps.map(step=>Number(/^        timeout-minutes: (\d+)$/m.exec(step)?.[1]));
 assert.ok(job&&stepMinutes.every(Number.isSafeInteger),'Every step must have an explicit timeout');
 const prepare=steps.findIndex(step=>/^        id: prepare$/m.test(step));
 assert.ok(prepare>=0);
 const criticalPathMs=releaseBudget.controllerSetupMs+recoveryObservationMs+releaseBudget.controllerExportMs;
 assert.equal(stepMinutes[prepare]*60000-criticalPathMs,210000);
 assert.equal(Number(job[1])-stepMinutes.reduce((sum,minutes)=>sum+minutes,0),9);
});

test('request expiry rejects oversized requests, the acceptance boundary, and earlier-expiring grants',()=>{
 for(const mode of ['prepare','verify']){
  assert.throws(()=>checkRequest(request(mode,requestLifetimeMs(mode)+1),{now:epoch}),/stale or invalid/);
  const valid=request(mode);
  assert.doesNotThrow(()=>checkRequest(valid,{now:reportDeadline(valid)-1}));
  assert.throws(()=>checkRequest(valid,{now:reportDeadline(valid)}),/stale or invalid/);
 }
 const endsEarly=grant(epoch-1200000);
 assert.throws(()=>checkRequest(request('prepare',requestLifetimeMs('prepare'),endsEarly),{now:epoch}),/cover the request lifetime/);
 const invalid=new URL(grant());invalid.searchParams.set('X-Amz-Date','20500230T000000Z');
 assert.throws(()=>checkRequest(request('prepare',requestLifetimeMs('prepare'),invalid.href),{now:epoch}),/cover the request lifetime/);
 assert.throws(()=>checkRequest(request('prepare',requestLifetimeMs('prepare'),grant(epoch,3601)),{now:epoch}),/Invalid recovery grant lifetime/);
});

test('receipt retrieval honors the same recovery deadline beyond twenty minutes',async t=>{
 t.mock.timers.enable({apis:['Date'],now:epoch});
 t.mock.method(globalThis,'fetch',async()=>{
  t.mock.timers.tick(1200001);
  return Response.json({passed:true});
 });
 assert.deepEqual(await getReport(object,{deadline:reportDeadline(request())}),{passed:true});
});

test('a late receipt or cancellation cannot become evidence',async t=>{
 t.mock.timers.enable({apis:['Date'],now:epoch});
 const abort=new AbortController(),status=[];
 const fetcher=t.mock.method(globalThis,'fetch',async()=>{
  t.mock.timers.tick(recoveryObservationMs);
  return Response.json({passed:true});
 });
 await assert.rejects(getReport(object,{deadline:reportDeadline(request()),onStatus:code=>status.push(code)}),/could not be retrieved/);
 abort.abort(new Error('synthetic reason'));
 await assert.rejects(getReport(object,{signal:abort.signal,onStatus:code=>status.push(code)}),/could not be retrieved/);
 assert.deepEqual(status,['DEADLINE','ABORTED']);
 assert.equal(fetcher.mock.callCount(),1);
});

test('cancellation defeats a report PUT and recovery-file read even when the provider returns success',async t=>{
 const folder=await mkdtemp(join(tmpdir(),'release-budget-test-'));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 let controller;
 const data=Buffer.from('synthetic recovery bytes');
 t.mock.method(globalThis,'fetch',async(_url,options)=>{
  assert.ok(options.signal instanceof AbortSignal);
  controller.abort();
  assert.equal(options.signal.aborted,true);
  return new Response(data);
 });
 controller=new AbortController();
 await assert.rejects(putReport(object,{passed:true},{signal:controller.signal}),{name:'AbortError'});
 controller=new AbortController();
 const expected={bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
 await assert.rejects(getFile(object,join(folder,'partial.age'),expected,{signal:controller.signal}),{name:'AbortError'});
});
