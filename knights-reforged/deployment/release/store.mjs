// Controller only. The private job receives scoped, short-lived object grants,
// never bucket credentials. Use the official S3 SDK with ordinary TLS checking.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {S3Client,PutObjectCommand,GetObjectCommand,GetBucketLifecycleConfigurationCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {grantLifetimeSeconds,httpsOrigin,logicalObjectPrefix,logicalRecoveryRoot} from './protocol.mjs';
export async function claimRehearsal(client,bucket,key,receipt){
 assert.match(key,/^kingdom-releases\/[a-f0-9]{40}\/gh_[0-9]+_[0-9]+_[a-f0-9]{32}\/promotion-claim\.json$/);
 const result=await client.send(new PutObjectCommand({Bucket:bucket,Key:key,IfNoneMatch:'*',
  ContentType:'application/json',Body:JSON.stringify(receipt)}),{abortSignal:AbortSignal.timeout(15000)});
 assert.ok(result.$metadata.httpStatusCode>=200&&result.$metadata.httpStatusCode<300,'Rehearsal claim was not accepted.');
}
export async function checkLogicalRetention(client,bucket){
 const {Rules:rules}=await client.send(new GetBucketLifecycleConfigurationCommand({Bucket:bucket}),{abortSignal:AbortSignal.timeout(15000)});
 assert.ok(Array.isArray(rules),'Storage did not return lifecycle rules.');
 const applicable=[];
 for(const rule of rules){
  if(rule.Status==='Disabled')continue;
  assert.equal(rule.Status,'Enabled');
  const filter=rule.Filter;
  assert.ok(filter===undefined||Object.keys(filter).length===1&&Object.hasOwn(filter,'Prefix'),'An enabled lifecycle rule has ambiguous scope.');
  assert.ok(rule.Prefix===undefined||filter===undefined);
  const prefix=filter?.Prefix??rule.Prefix??'';
  assert.equal(typeof prefix,'string');
  if(prefix.startsWith(logicalRecoveryRoot)||logicalRecoveryRoot.startsWith(prefix))applicable.push({rule,prefix});
 }
 assert.equal(applicable.length,1,'Logical recovery must have one dedicated lifecycle rule.');
 const [{rule,prefix}]=applicable;
 assert.equal(prefix,logicalRecoveryRoot,'Logical recovery must not inherit a broader lifecycle rule.');
 assert.deepEqual(Object.keys(rule.Expiration??{}),['Days']);
 const days=rule.Expiration.Days;
 assert.ok(Number.isSafeInteger(days)&&days>=1&&days<=7,'Logical recovery objects must expire within seven days.');
 assert.ok(!Object.keys(rule).some(key=>!['ID','Status','Filter','Prefix','Expiration'].includes(key)),'Logical recovery requires an expiration-only lifecycle rule.');
 return days;
}
export async function claimRecoveryControl(client,bucket,key,receipt){
 assert.match(key,/^kingdom-release-control\/(?:bootstrap\/[a-f0-9-]{36}|logical\/\d{4}-\d{2}-\d{2})\.json$/);
 const put=new PutObjectCommand({Bucket:bucket,Key:key,IfNoneMatch:'*',ContentType:'application/json',Body:JSON.stringify(receipt)});
 const result=await client.send(put,{abortSignal:AbortSignal.timeout(15000)});
 assert.ok(result.$metadata.httpStatusCode>=200&&result.$metadata.httpStatusCode<300,'The one-time recovery control claim was not accepted.');
}

export function recoveryStore(env=process.env){
 const endpoint=httpsOrigin(env.KINGDOM_BACKUP_ENDPOINT);
 assert.match(env.KINGDOM_BACKUP_BUCKET??'',/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
 assert.ok(env.KINGDOM_BACKUP_ACCESS_KEY_ID&&env.KINGDOM_BACKUP_SECRET_ACCESS_KEY,'Configure private recovery-bucket credentials.');
 assert.ok(env.KINGDOM_BACKUP_REGION&&env.KINGDOM_BACKUP_REGION.length<100);
 const pathStyle=env.KINGDOM_BACKUP_PATH_STYLE||'false';assert.ok(['true','false'].includes(pathStyle));
 assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED,'0');
 const options={endpoint,region:env.KINGDOM_BACKUP_REGION,forcePathStyle:pathStyle==='true',
  credentials:{accessKeyId:env.KINGDOM_BACKUP_ACCESS_KEY_ID,secretAccessKey:env.KINGDOM_BACKUP_SECRET_ACCESS_KEY},
  requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'};
 const client=new S3Client({...options,maxAttempts:2});
 const claimClient=new S3Client({...options,maxAttempts:1});
 const sign=(command,expiresIn)=>getSignedUrl(client,command,{expiresIn,unhoistableHeaders:new Set(['if-none-match']),signableHeaders:new Set(['if-none-match'])});
 return {
  claimRehearsal:(key,receipt)=>claimRehearsal(client,env.KINGDOM_BACKUP_BUCKET,key,receipt),
  claimBootstrap:receipt=>claimRecoveryControl(claimClient,env.KINGDOM_BACKUP_BUCKET,
   'kingdom-release-control/bootstrap/'+receipt.fromDeploymentId+'.json',receipt),
  claimLogicalPoint:(receipt,now=new Date())=>claimRecoveryControl(claimClient,env.KINGDOM_BACKUP_BUCKET,
   'kingdom-release-control/logical/'+now.toISOString().slice(0,10)+'.json',receipt),
  checkLogicalRetention:()=>checkLogicalRetention(client,env.KINGDOM_BACKUP_BUCKET),
  async logicalProbeGrants(commit,runId){
   assert.match(commit,/^[a-f0-9]{40}$/);
   assert.match(runId,/^[1-9][0-9]{0,15}$/);
   const key=logicalRecoveryRoot+'conditional-probe/'+commit+'/'+runId+'_'+randomBytes(16).toString('hex')+'.bin';
   const object={Bucket:env.KINGDOM_BACKUP_BUCKET,Key:key};
   const put=await sign(new PutObjectCommand({...object,IfNoneMatch:'*'}),90);
   const get=await sign(new GetObjectCommand(object),90);
   return {put,get};
  },
  async grant(key,method,scope){
   assert.match(key,/^(?:kingdom-releases|kingdom-logical)\/[a-f0-9]{40}\/gh_[0-9]+_[0-9]+_[a-f0-9]{32}\/(?:realm\.dump\.age|prepare\.json|logical\.json|verify\.json)$/);
   assert.ok(['PUT','GET'].includes(method));
   const [,commit,jobId,file]=key.split('/'),logical=key.startsWith(logicalRecoveryRoot);
   if(logical)assert.equal(key,logicalObjectPrefix(commit,jobId)+file);
   assert.ok(!logical&&scope==='prepare'&&(file==='prepare.json'||file==='realm.dump.age')||
    logical&&scope==='logical'&&(file==='logical.json'||file==='realm.dump.age')||
    !logical&&scope==='verify'&&file==='verify.json'||scope==='export'&&method==='GET'&&file==='realm.dump.age');
   const command=method==='PUT'?new PutObjectCommand({Bucket:env.KINGDOM_BACKUP_BUCKET,Key:key,IfNoneMatch:'*'}):new GetObjectCommand({Bucket:env.KINGDOM_BACKUP_BUCKET,Key:key});
   return sign(command,grantLifetimeSeconds(scope));
  },
  close(){claimClient.destroy();client.destroy();}
 };
}
