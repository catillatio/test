import assert from 'node:assert/strict';
import test from 'node:test';
import {checkLogicalCost,logicalCostCeiling,logicalCostModel} from '../deployment/release/logical-cost.mjs';

const serviceId=digit=>`${digit.repeat(8)}-1111-4111-8111-${digit.repeat(12)}`;
const settings={projectId:serviceId('1'),environmentId:serviceId('2'),workerServiceId:serviceId('3'),gameServiceId:serviceId('4')};
const env={RAILWAY_PG_SERVICE_ID:serviceId('5')};
const worker={vCPUs:2,memoryGB:8},full={vCPUs:24,memoryGB:24},small={vCPUs:4,memoryGB:4};

test('logical release models direct phases separately from the previously observed source memory reserve',()=>{
 const model=logicalCostModel({worker,source:full,game:full,retentionDays:7,rolloutSeconds:345});
 assert.ok(model.directPhaseTotal>0.53&&model.directPhaseTotal<logicalCostCeiling);
 assert.ok(model.guardedEstimate>0.66&&model.guardedEstimate<0.68);
});

test('logical release checks the effective worker cap and production target before any dispatch',async()=>{
 const run=change=>{
  const data={environment:{id:settings.environmentId,projectId:settings.projectId,name:'production',config:{services:{
   [settings.workerServiceId]:{deploy:{multiRegionConfig:{iad:{numReplicas:1}}}},[settings.gameServiceId]:{deploy:{}}
  }}},worker:{serviceId:settings.workerServiceId,environmentId:settings.environmentId,restartPolicyType:'NEVER',
   startCommand:'node deployment/release/worker.mjs',numReplicas:null,activeDeployments:[]},
  workerLimits:{...worker},sourceLimits:{...small},gameLimits:{...small},pending:{edges:[]}};
  change?.(data);
  return checkLogicalCost(settings,env,7,{api:async(query,variables)=>{
   assert.match(query,/^query/);assert.equal(variables.worker,settings.workerServiceId);return data;
  }});
 };
 assert.ok((await run()).guardedEstimate<logicalCostCeiling);
 for(const change of [d=>{d.workerLimits.memoryGB=24;},d=>{d.workerLimits=null;},d=>{d.worker.restartPolicyType='ON_FAILURE';},
  d=>{d.worker.activeDeployments=[{instances:[{status:'RUNNING'}]}];},d=>{d.pending.edges=[{node:{id:serviceId('8')}}];},
  d=>{d.sourceLimits=full;d.gameLimits=full;}])await assert.rejects(run(change));
});
