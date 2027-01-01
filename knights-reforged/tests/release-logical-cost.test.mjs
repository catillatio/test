import assert from 'node:assert/strict';
import test from 'node:test';
import {checkLogicalCost,checkLogicalRunnerSpace,logicalCostCeiling,logicalCostModel} from '../deployment/release/logical-cost.mjs';

const serviceId=digit=>`${digit.repeat(8)}-1111-4111-8111-${digit.repeat(12)}`;
const settings={projectId:serviceId('1'),environmentId:serviceId('2'),workerServiceId:serviceId('3'),gameServiceId:serviceId('4')};
const env={RAILWAY_PG_SERVICE_ID:serviceId('5')};
const worker={vCPUs:2,memoryGB:8},full={vCPUs:24,memoryGB:24};
const effective=({vCPUs,memoryGB})=>({containers:{cpu:vCPUs,memoryBytes:memoryGB*1_000_000_000}});

test('logical release models direct phases separately from the previously observed source memory reserve',()=>{
 const model=logicalCostModel({worker,source:full,game:full,retentionDays:7,rolloutSeconds:345});
 assert.equal(logicalCostCeiling,1);
 assert.equal(model.transfer.toFixed(4),'0.2574');
 assert.equal(model.storage.toFixed(4),'0.0198');
 assert.equal(model.directPhaseTotal.toFixed(4),'0.6522');
 assert.equal(model.priorAttemptReserve,0.147);
 assert.equal(model.sourceMemoryReserve,0.131);
 assert.equal(model.guardedEstimate.toFixed(4),'0.9302');
});

test('logical runner requires room for export and extraction on both paths before the claim',async()=>{
 const env={GITHUB_WORKSPACE:'work',RUNNER_TEMP:'temp'};
 const check=low=>checkLogicalRunnerSpace(env,{space:async path=>({bavail:10134217728n+(low===path?0n:1n),bsize:1n})});
 await check();
 for(const path of ['work','temp'])await assert.rejects(check(path),/runner scratch/);
});

test('logical release checks the effective worker cap and production target before any dispatch',async()=>{
 const run=change=>{
  const data={environment:{id:settings.environmentId,projectId:settings.projectId,name:'production',config:{services:{
   [settings.workerServiceId]:{deploy:{multiRegionConfig:{iad:{numReplicas:1}}}},[settings.gameServiceId]:{deploy:{}}
  }}},worker:{serviceId:settings.workerServiceId,environmentId:settings.environmentId,restartPolicyType:'NEVER',
   startCommand:'node deployment/release/worker.mjs',numReplicas:null,activeDeployments:[]},
  workerLimits:effective(worker),sourceLimits:effective(full),gameLimits:effective(full),pending:{edges:[]}};
  change?.(data);
  return checkLogicalCost(settings,env,7,{api:async(query,variables)=>{
   assert.match(query,/^query/);assert.equal(variables.worker,settings.workerServiceId);return data;
  }});
 };
 assert.equal((await run()).guardedEstimate.toFixed(4),'0.9302');
 for(const change of [d=>{d.workerLimits.containers.memoryBytes=8_000_000_001;},d=>{d.workerLimits=null;},d=>{d.workerLimits={...worker};},
  d=>{d.workerLimits.containers.cpu=2.01;},d=>{d.workerLimits.containers.memoryBytes=7.5;},d=>{d.worker.restartPolicyType='ON_FAILURE';},
  d=>{d.worker.activeDeployments=[{instances:[{status:'RUNNING'}]}];},d=>{d.pending.edges=[{node:{id:serviceId('8')}}];},
  // This would pass if the cost of the failed attempt were omitted.
  d=>{d.sourceLimits=effective({vCPUs:34,memoryGB:34});}])await assert.rejects(run(change));
});
