import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recoveryStore} from './store.mjs';
import {confirmLogicalDuplicate,getFile,putLogicalFile} from './transfer.mjs';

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
 stage='COMPLETE_DUPLICATE';
 const status=await confirmLogicalDuplicate(put,{signal});
 stage='READBACK';
 const expected={bytes:1,sha256:createHash('sha256').update('A').digest('hex')};
 const unchanged=await getFile(get,readback,expected,{signal}).then(()=>true,()=>false);
 console.log('GABE_STORAGE_DUPLICATE: '+JSON.stringify({status,unchanged}));
 stage='CONDITIONAL_EVIDENCE';
 assert.equal(unchanged,true);
 console.log('GABE_STORAGE_PROBE: PASS');
}catch{
 console.error('GABE_STORAGE_PROBE: FAIL '+stage);
 process.exitCode=1;
}finally{
 store?.close();
 if(folder)await rm(folder,{recursive:true,force:true});
}
