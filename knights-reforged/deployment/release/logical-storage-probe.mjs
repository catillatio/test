import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recoveryStore} from './store.mjs';
import {confirmLogicalPrecondition,getFile,putLogicalFile} from './transfer.mjs';

// Only the one-byte disposable marker can reach this completed duplicate PUT.
function putDuplicate(url,signal){
 return new Promise((resolve,reject)=>{
  const task=request(url,{method:'PUT',agent:false,signal,headers:{
   'if-none-match':'*','content-type':'application/octet-stream','content-length':'1'
  }},response=>{
   const {statusCode}=response;
   response.destroy();
   resolve(Number.isInteger(statusCode)&&statusCode>=200&&statusCode<=599?statusCode:null);
  });
  task.once('error',()=>reject(new Error('Synthetic duplicate PUT failed.')));
  task.end('B');
 });
}

let stage='BINDING',store,folder;
try{
 const env=process.env;
 assert.equal(env.GITHUB_REPOSITORY,'catillatio/test');
 assert.equal(env.GITHUB_REF,'refs/heads/release/production');
 assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');
 assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
 const signal=AbortSignal.timeout(60_000);
 store=recoveryStore(env);
 stage='LIFECYCLE';
 await store.checkLogicalRetention();
 stage='GRANTS';
 const {put,get}=await store.logicalProbeGrants(env.GITHUB_SHA,env.GITHUB_RUN_ID);
 folder=await mkdtemp(join(tmpdir(),'kingdom-storage-probe-'));
 const original=join(folder,'original'),readback=join(folder,'readback');
 await writeFile(original,'A',{mode:0o600,flag:'wx'});
 stage='FIRST_PUT';
 await putLogicalFile(put,original,{signal});
 stage='HEADER_ONLY';
 let observation;
 try{await confirmLogicalPrecondition(put,1,{signal,onResult:value=>{observation=value;}});}
 catch{assert.ok(observation,'The header-only observation was unavailable.');}
 console.log('GABE_STORAGE_HEADER_ONLY: '+JSON.stringify(observation));
 stage='COMPLETE_DUPLICATE';
 const status=await putDuplicate(put,signal);
 stage='READBACK';
 const expected={bytes:1,sha256:createHash('sha256').update('A').digest('hex')};
 const unchanged=await getFile(get,readback,expected,{signal}).then(()=>true,()=>false);
 console.log('GABE_STORAGE_DUPLICATE: '+JSON.stringify({status,unchanged}));
 stage='CONDITIONAL_EVIDENCE';
 assert.equal(status,412);
 assert.equal(unchanged,true);
 stage='HEADER_ONLY_GATE';
 assert.equal(observation?.outcome,'FINAL_412');
 console.log('GABE_STORAGE_PROBE: PASS');
}catch{
 console.error('GABE_STORAGE_PROBE: FAIL '+stage);
 process.exitCode=1;
}finally{
 store?.close();
 if(folder)await rm(folder,{recursive:true,force:true});
}
