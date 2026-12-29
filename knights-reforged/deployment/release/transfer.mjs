import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {finished,pipeline} from 'node:stream/promises';
import {Readable,Transform} from 'node:stream';
import {stat} from 'node:fs/promises';
import {request as httpsRequest} from 'node:https';
import timers from 'node:timers/promises';
import {logicalCiphertextLimitBytes,recoveryObservationMs,releaseBudget} from './protocol.mjs';
const httpsOnly=url=>{const target=new URL(url);assert.equal(target.protocol,'https:');assert.ok(!target.username&&!target.password);};

function operationSignal(timeout,signal){
 const timer=AbortSignal.timeout(timeout);
 return signal?AbortSignal.any([signal,timer]):timer;
}
export async function fileDigest(path,{signal}={}){
 const hash=createHash('sha256');for await(const chunk of createReadStream(path,{signal}))hash.update(chunk);
 const bytes=(await stat(path)).size;
 signal?.throwIfAborted();
 return {sha256:hash.digest('hex'),bytes};
}
// All URLs are exact per-object, short-lived SigV4 grants. Redirects are fatal:
// never forward backup data or authorization to an unexpected destination.
export async function putFile(url,path,{verifyExisting=false,signal}={}){
 httpsOnly(url);
 const size=(await stat(path)).size;
 const active=operationSignal(600000,signal);
 active.throwIfAborted();
 const body=createReadStream(path,{signal:active});
 const closed=new Promise(resolve=>body.once('close',resolve));
 const sent=finished(body,{cleanup:true,signal:active});
 // An early response can end the request before reading the whole file.
 sent.catch(()=>{});
 try{
  const response=await fetch(url,{method:'PUT',redirect:'error',headers:{'if-none-match':'*','content-type':'application/octet-stream','content-length':String(size)},body,duplex:'half',signal:active});
  const status=response.status;await response.body?.cancel();
  active.throwIfAborted();
  if(verifyExisting)assert.equal(status,412,'Recovery storage did not enforce conditional writes; promotion stopped.');
  else{
   assert.ok(status>=200&&status<300,'Private recovery upload failed; promotion stopped.');
   await sent;
   assert.equal(body.bytesRead,size,'Private recovery upload did not consume the expected bytes.');
  }
 }finally{
  body.destroy();
  await closed;
 }
 active.throwIfAborted();
 if(body.errored)throw body.errored;
}
function logicalPutHeaders(size){
 assert.ok(Number.isSafeInteger(size)&&size>0&&size<=logicalCiphertextLimitBytes,'Logical archive exceeds its cost envelope.');
 return {'if-none-match':'*','content-type':'application/octet-stream','content-length':String(size)};
}
export async function putLogicalFile(url,path,{signal,request=httpsRequest}={}){
 httpsOnly(url);
 const {size}=await stat(path),headers=logicalPutHeaders(size);
 const active=operationSignal(600000,signal);
 active.throwIfAborted();
 // Use one socket and no redirect, retry, or pooled transport. A changing file
 // cannot put bytes beyond the signed request's verified Content-Length.
 let task,response;
 const accepted=new Promise((resolve,reject)=>{
  task=request(url,{method:'PUT',agent:false,headers,signal:active},result=>{
   response=result;
   if(result.statusCode>=200&&result.statusCode<300)resolve();
   else reject(new Error('Private logical recovery upload failed.'));
  });
  task.on('error',()=>reject(new Error('Private logical recovery upload failed.')));
 });
 const body=createReadStream(path,{start:0,end:size-1,signal:active});
 try{
  await Promise.all([pipeline(body,task,{signal:active}),accepted]);
  active.throwIfAborted();
  assert.equal(body.bytesRead,size,'Private logical recovery upload did not consume the expected bytes.');
 }finally{
  body.destroy();response?.destroy();task?.destroy();
 }
}
// Complete one conditional PUT with a fixed byte. After the required 412,
// callers still verify the original object's length and checksum separately.
export async function confirmLogicalDuplicate(url,{signal,request=httpsRequest,onStatus}={}){
 httpsOnly(url);
 const target=new URL(url);
 assert.match(target.pathname,/^\/(?:[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/)?kingdom-logical\/(?:[a-f0-9]{40}\/gh_[1-9][0-9]{0,15}_1_[a-f0-9]{32}\/realm\.dump\.age|conditional-probe\/[a-f0-9]{40}\/[1-9][0-9]{0,15}_[a-f0-9]{32}\.bin)$/);
 assert.ok(!target.hash&&target.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-none-match'),
  'Logical duplicate requires a signed overwrite condition.');
 const active=operationSignal(15000,signal);
 active.throwIfAborted();
 let task,response;
 try{
  const status=await new Promise((resolve,reject)=>{
   task=request(url,{method:'PUT',agent:false,headers:logicalPutHeaders(1),signal:active},result=>{
    response=result;
    const code=result.statusCode;
    resolve(Number.isInteger(code)&&code>=200&&code<=599?code:null);
   });
   task.once('error',()=>reject(new Error('Logical duplicate PUT failed.')));
   task.end('B');
  });
  active.throwIfAborted();
  onStatus?.(status);
  assert.equal(status,412,'Recovery storage did not enforce the exact logical conditional write.');
  return status;
 }finally{
  response?.destroy();task?.destroy();
 }
}
export async function putReport(url,report,{signal}={}){
 httpsOnly(url);
 const active=operationSignal(30000,signal);
 active.throwIfAborted();
 const response=await fetch(url,{method:'PUT',redirect:'error',headers:{'if-none-match':'*','content-type':'application/json'},body:JSON.stringify(report),signal:active});
 const accepted=response.ok;await response.body?.cancel();
 active.throwIfAborted();
 assert.ok(accepted,'Private verification report upload failed.');
}
export async function getFile(url,path,expected,{signal}={}){
 httpsOnly(url);
 const active=operationSignal(600000,signal);
 active.throwIfAborted();
 const response=await fetch(url,{redirect:'error',signal:active});
 assert.equal(response.status,200,'Independent backup download failed.');
 const length=response.headers.get('content-length');if(length!==null)assert.equal(Number(length),expected.bytes,'Truncated recovery response.');
 let size=0;const hash=createHash('sha256');
 const bounded=new Transform({transform(chunk,encoding,callback){
  size+=chunk.length;if(size>expected.bytes)return callback(new Error('Recovery file exceeds its verified length.'));
  hash.update(chunk);callback(null,chunk);
 }});
 await pipeline(Readable.fromWeb(response.body),bounded,createWriteStream(path,{flags:'wx',mode:0o600}),{signal:active});
 active.throwIfAborted();
 assert.equal(size,expected.bytes);assert.equal(hash.digest('hex'),expected.sha256,'Independent recovery checksum mismatch.');
}
// S3 can return 403 for an absent key when ListBucket is not granted. A 403
// alone cannot distinguish readiness from denied access or an invalid signature.
// Only this exact report GET may wait on it; it never counts as evidence.
export async function getReport(url,{wait=false,deadline=Date.now()+releaseBudget.verifyMs,signal,onStatus=()=>{}}={}){
 httpsOnly(url);
 assert.ok(Number.isFinite(deadline));
 const end=Math.min(deadline,Date.now()+recoveryObservationMs),seen=new Set();
 const status=code=>{if(!seen.has(code)){seen.add(code);onStatus(code);}};
 const fail=code=>{status(code);throw new Error('The private verification report could not be retrieved.');};
 const check=()=>{if(signal?.aborted)fail('ABORTED');if(Date.now()>=end)fail('DEADLINE');};
 for(;;){
  check();
  const attempt=AbortSignal.timeout(Math.min(15000,end-Date.now()));
  let response;
  try{response=await fetch(url,{redirect:'error',cache:'no-store',signal:signal?AbortSignal.any([signal,attempt]):attempt});}
  catch{check();fail('TRANSPORT_FAILURE');}
  const httpStatus=response.status;
  if(httpStatus!==200){
   await response.body?.cancel();
   // Only a captured integer can enter diagnostics: never coerce provider data.
   status(Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599?'HTTP_'+httpStatus:'HTTP_OTHER');
   check();
   if(wait&&(httpStatus===403||httpStatus===404)){
    // Keep the 3-second cadence within the original absolute job deadline.
    // Reuse the grant without re-signing or inspecting provider bodies.
    try{await timers.setTimeout(Math.min(3000,end-Date.now()),undefined,{signal});}
    catch{check();fail('TRANSPORT_FAILURE');}
    continue;
   }
   fail('HTTP_REJECTED');
  }
  const pieces=[];let bytes=0;
  try{
   check();
   for await(const chunk of response.body){
    check();bytes+=chunk.length;
    if(bytes>100000)fail('REPORT_TOO_LARGE');
    pieces.push(chunk);
   }
  }catch{check();fail('BODY_REJECTED');}
  check();
  let report;try{report=JSON.parse(Buffer.concat(pieces).toString('utf8'));}catch{fail('INVALID_JSON');}
  check();
  status('JSON_RECEIVED');
  // Parsing is not approval. The controller still requires checkJobReport,
  // independent deployment identity, ciphertext export and every later gate.
  return report;
 }
}
