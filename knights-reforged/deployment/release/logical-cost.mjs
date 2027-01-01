import assert from 'node:assert/strict';
import {railwayClient} from './registrar-config.mjs';
import {statfs} from 'node:fs/promises';
import {logicalArtifactLimitBytes,logicalCiphertextLimitBytes,uuid} from './protocol.mjs';

export const logicalWorkerLimits=Object.freeze({vCPUs:2,memoryGB:8});
// Maximum incremental estimate for one protected logical capture. Periodic
// recovery also needs a separately approved monthly spend and cadence.
export const logicalCostCeiling=1;
const monthMinutes=30*24*60;
const compute=(limits,minutes)=>(limits.vCPUs*20+limits.memoryGB*10)*minutes/monthMinutes;
// RailQL showed $0.131 of RAM above the pre-dump baseline during the
// observed post-dump period. Traffic and Linux caching were both present.
// Preserve that reserve when assessing the same live source and release cap.
const sourceMemoryReserve=0.131;
// Shared bootstrap allowance. Run 53055185459 used ~$0.01530 of sampled
// worker + primary resources. Include its own $0.131 tail and round up.
const priorAttemptReserve=0.147;

// The upload and independent extraction overlap on the hosted runner.
// Budget both on either mount even when the provider co-locates the paths.
export async function checkLogicalRunnerSpace(env,{space=statfs}={}){
 for(const path of [env.GITHUB_WORKSPACE,env.RUNNER_TEMP]){
  assert.ok(path);
  const {bavail,bsize}=await space(path,{bigint:true});
  const required=2n*BigInt(logicalArtifactLimitBytes)+128n*1024n*1024n;
  assert.ok(bsize>0n&&bavail*bsize>required,'Insufficient runner scratch for the retained logical archive.');
 }
}

// Direct-phase model at published decimal-GB rates. General database memory
// after the dump, transport overhead beyond the allowance and provider setup
// are not measured by these phase clocks. This is not a billing guarantee.
export function logicalCostModel({worker,source,game,retentionDays,rolloutSeconds}){
 // Reserve 4% wire overhead (previously 0.10 GB on 2.95 GB) and a
 // partial lifecycle day. Always price the maximum, even on smaller disks.
 const encryptedGB=logicalCiphertextLimitBytes/1_000_000_000;
 const transfer=encryptedGB*1.04*0.05;
 const storage=encryptedGB*0.015*(retentionDays+1)/30;
 const workerCost=compute(worker,24);
 const sourceCost=compute(source,12.75);
 const rollout=compute(game,rolloutSeconds/60);
 const directPhaseTotal=transfer+storage+workerCost+sourceCost+rollout;
 return {transfer,storage,worker:workerCost,source:sourceCost,rollout,directPhaseTotal,sourceMemoryReserve,priorAttemptReserve,
  guardedEstimate:directPhaseTotal+sourceMemoryReserve+priorAttemptReserve};
}

const limitQuery=`query KingdomLogicalCost($projectId:String!,$environmentId:String!,$worker:String!,$source:String!,$game:String!){
 environment(id:$environmentId,projectId:$projectId){id name projectId config(decryptVariables:false)}
 worker:serviceInstance(environmentId:$environmentId,serviceId:$worker){serviceId environmentId numReplicas restartPolicyType startCommand activeDeployments{id status instances{id status}}}
 workerLimits:serviceInstanceLimits(environmentId:$environmentId,serviceId:$worker)
 sourceLimits:serviceInstanceLimits(environmentId:$environmentId,serviceId:$source)
 gameLimits:serviceInstanceLimits(environmentId:$environmentId,serviceId:$game)
 pending:deployments(input:{projectId:$projectId,environmentId:$environmentId,serviceId:$worker,status:{in:[WAITING,NEEDS_APPROVAL,QUEUED,INITIALIZING,BUILDING,DEPLOYING,REMOVING]}},first:1){edges{node{id}}}
}`;

function limits(value){
 // The effective read returns containers.cpu and containers.memoryBytes.
 // The vCPUs and memoryGB fields are inputs for the limits update mutation.
 const {cpu,memoryBytes}=value?.containers??{};
 assert.ok(Number.isFinite(cpu)&&cpu>0&&Number.isSafeInteger(memoryBytes)&&memoryBytes>0,'Railway did not report explicit resource limits.');
 return {vCPUs:cpu,memoryGB:memoryBytes/1_000_000_000};
}

export async function checkLogicalCost(settings,env,retentionDays,{api=railwayClient(env.RAILWAY_TOKEN)}={}){
 const target={projectId:settings.projectId,environmentId:settings.environmentId,worker:settings.workerServiceId,
  source:env.RAILWAY_PG_SERVICE_ID,game:settings.gameServiceId};
 for(const id of Object.values(target))assert.match(id??'',uuid);
 assert.equal(new Set([target.worker,target.source,target.game]).size,3);
 assert.ok(Number.isInteger(retentionDays)&&retentionDays>=1&&retentionDays<=7);
 const data=await api(limitQuery,target);
 assert.equal(data.environment?.id,target.environmentId);assert.equal(data.environment?.projectId,target.projectId);
 assert.equal(data.environment?.name,'production');
 const {worker}=data;
 assert.equal(worker?.serviceId,target.worker);assert.equal(worker.environmentId,target.environmentId);
 assert.equal(worker.restartPolicyType,'NEVER');assert.equal(worker.startCommand,'node deployment/release/worker.mjs');
 assert.deepEqual(data.pending?.edges,[]);
 assert.ok(Array.isArray(worker.activeDeployments)&&worker.activeDeployments.every(attempt=>attempt.instances.every(instance=>['EXITED','REMOVED'].includes(instance.status))),'Another recovery worker is active.');
 const config=data.environment.config;
 const workerDeploy=config?.services?.[target.worker]?.deploy;
 const regions=Object.values(workerDeploy?.multiRegionConfig??{});
 assert.equal(worker.numReplicas??regions.reduce((sum,region)=>sum+region.numReplicas,0),1);
 assert.ok(regions.length===0||regions.length===1&&regions[0].numReplicas===1);
 const workerLimit=limits(data.workerLimits),source=limits(data.sourceLimits),game=limits(data.gameLimits);
 for(const key of ['vCPUs','memoryGB'])assert.ok(workerLimit[key]<=logicalWorkerLimits[key],'The dedicated backup worker exceeds its release resource cap.');
 const gameConfig=config?.services?.[target.game];
 assert.ok(gameConfig?.deploy);
 for(const key of ['RAILWAY_HEALTHCHECK_TIMEOUT_SEC','RAILWAY_DEPLOYMENT_OVERLAP_SECONDS','RAILWAY_DEPLOYMENT_DRAINING_SECONDS']){
  assert.ok(!Object.hasOwn(gameConfig.variables??{},key)&&!Object.hasOwn(config.sharedVariables??{},key),'Rollout has an unqualified timing override.');
 }
 const rolloutSeconds=(gameConfig.deploy.healthcheckTimeout??300)+45;
 assert.ok(Number.isInteger(rolloutSeconds)&&rolloutSeconds>=45&&rolloutSeconds<=345);
 const cost=logicalCostModel({worker:workerLimit,source,game,retentionDays,rolloutSeconds});
 assert.ok(cost.guardedEstimate<=logicalCostCeiling,'Direct phase costs and observed source headroom exceed the approved release budget.');
 return cost;
}
