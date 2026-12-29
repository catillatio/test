import assert from 'node:assert/strict';
import test from 'node:test';
import {checkLogicalCost,logicalCostCeiling,logicalCostModel} from '../deployment/release/logical-cost.mjs';

const serviceId=digit=>`${digit.repeat(8)}-1111-4111-8111-${digit.repeat(12)}`;
const settings={projectId:serviceId('1'),environmentId:serviceId('2'),workerServiceId:serviceId('3'),gameServiceId:serviceId('4')};
const env={RAILWAY_PG_SERVICE_ID:serviceId('5')};
const worker={vCPUs:2,memoryGB:8},full={vCPUs:24,memoryGB:24};
const effective=({vCPUs,memoryGB})=>({containers:{cpu:vCPUs,memoryBytes:memoryGB*1_000_000_000}});

test('logical release models direct phases separately from the previously observed source memory reserve',()=>{
 const model=logicalCostModel({worker,source:full,game:full,retentionDays:7,rolloutSeconds:345});
 assert.equal(logicalCostCeiling,1);
 assert.ok(model.directPhaseTotal>0.53&&model.directPhaseTotal<0.54);
 assert.ok(model.guardedEstimate>0.66&&model.guardedEstimate<0.68);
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
 assert.equal((await run()).guardedEstimate.toFixed(4),'0.6703');
 for(const change of [d=>{d.workerLimits.containers.memoryBytes=8_000_000_001;},d=>{d.workerLimits=null;},d=>{d.workerLimits={...worker};},
  d=>{d.workerLimits.containers.cpu=2.01;},d=>{d.workerLimits.containers.memoryBytes=7.5;},d=>{d.worker.restartPolicyType='ON_FAILURE';},
  d=>{d.worker.activeDeployments=[{instances:[{status:'RUNNING'}]}];},d=>{d.pending.edges=[{node:{id:serviceId('8')}}];},
  d=>{d.sourceLimits=effective({vCPUs:80,memoryGB:80});}])await assert.rejects(run(change));
});
