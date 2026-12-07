import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../public/realm.js',import.meta.url),'utf8');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const timestamp='2026-10-17T12:00:00.000Z';
const node=(extra={})=>({textContent:'',dataset:{},classList:{toggle(){}},...extra});
function browser(fetch,{land=false,incomeNext=''}={}){
  let elapsed=0;const intervals=[],listeners=new Map(),windowListeners=new Map(),requests=[];
  const root=node({dataset:{serverTime:timestamp,stateVersion:'5',attackReady:'2099-01-01T00:00:00.000Z',incomeNext}}),wallet=node({textContent:'60'});
  const values={health:node({textContent:'60'}),mana:node({textContent:'10'}),spirit:node({textContent:'0'})};
  const timers=Object.fromEntries(['health','mana','spirit'].map(name=>[name,node({dataset:{next:name==='mana'?'2026-10-17T12:00:05.000Z':''}})]));
  const meters=Object.fromEntries(['health','mana','spirit'].map(name=>[name,node()]));
  const quantityMenu=node({textContent:'Quantity controls',dataset:{level:'1'}}),paymentTimer=node(),xp=node(),level=node(),hourly=node(),quest=node({dataset:{questRun:'border-patrol'},disabled:false}),attack=node({dataset:{attackReady:'true'},disabled:true}),status=node();
  const capLabel=node(),progressLevel=node(),xpDetail=node(),xpSummary=node({setAttribute(name,value){this[name]=value;}});
  const progressElements=[xp,node(),node()];
  for(const element of progressElements)element.remove=()=>{element.removed=true;};
  root.querySelector=selector=>{
    for(const name of ['health','mana','spirit']){
      if(selector==='[data-resource-value="'+name+'"]')return values[name];
      if(selector==='[data-resource-meter="'+name+'"]')return meters[name];
      if(selector==='[data-recovery="'+name+'"]')return timers[name];
    }
    if(selector==='[data-level]')return level;
    if(selector==='[data-payment-countdown]')return paymentTimer;
    if(selector==='[data-payment-gold]')return hourly;
    return null;
  };
  root.querySelectorAll=selector=>selector==='[data-recovery]'?Object.values(timers):[];
  const document={hidden:false,querySelector:selector=>selector==='[data-realm-state]'?root:selector==='[data-land-screen]'&&land?{}:selector==='[data-xp-meter]'?xp:selector==='[data-xp-summary]'?xpSummary:null,
    querySelectorAll:selector=>{
      if(selector==='[data-wallet-gold]')return [wallet];if(selector==='[data-level]')return [level,quantityMenu];
      if(selector==='[data-next-level-label]')return [capLabel];
      if(selector==='[data-progression-level]')return [progressLevel];
      if(selector==='[data-xp-panel-detail]')return [xpDetail];
      if(selector==='[data-xp-meter], [data-next-level-meter], [data-next-unlock]')return progressElements;
      if(selector==='[data-payment-gold]')return [hourly];
      if(selector==='[data-quest-run]')return [quest];if(selector==='button[data-attack-ready]')return [attack];
      if(selector==='[data-connection-status]')return [status];
      for(const name of ['health','mana','spirit'])if(selector==='[data-resource-value="'+name+'"]')return [values[name]];
      return [];
    },addEventListener:(name,fn)=>listeners.set(name,fn),dispatchEvent:event=>listeners.get(event.type)?.(event)};
  runInNewContext(source,{document,window:{addEventListener:(name,fn)=>windowListeners.set(name,fn)},CustomEvent:class{constructor(type,options={}){this.type=type;this.detail=options.detail;}},performance:{now:()=>elapsed},AbortController,
    fetch:async(url,options)=>{requests.push({url,options});return fetch();},
    setTimeout:()=>1,clearTimeout:()=>{},setInterval:(callback,delay)=>intervals.push({callback,delay})});
  return {quantityMenu,wallet,values,timers,meters,xp,level,capLabel,progressLevel,xpDetail,xpSummary,progressElements,hourly,paymentTimer,quest,attack,status,requests,document,listeners,windowListeners,
    tick(ms){elapsed+=ms;intervals.find(t=>t.delay===1000).callback();},
    poll(){intervals.find(t=>t.delay===60000).callback();},
    apply(state){listeners.get('realm-state')({detail:state});}};
}
const state=(extra={})=>({stateVersion:6,serverTime:'2026-10-17T12:00:05.000Z',attackReadyAt:timestamp,gold:72,level:2,levelXp:3,levelRequirement:18,
  health:70,maxHealth:110,mana:11,maxMana:21,spirit:1,maxSpirit:3,healthNextAt:null,manaNextAt:'2026-10-17T12:05:05.000Z',spiritNextAt:null,
  quests:[{id:'border-patrol',ready:true}],...extra});
const response=body=>({ok:true,json:async()=>({state:body})});

test('resource countdowns never mint resources; overlapping due ticks send one authenticated read',async()=>{
  let finish;const page=browser(()=>new Promise(resolve=>{finish=resolve;}));
  page.tick(5000);page.tick(1000);assert.equal(page.requests.length,1);assert.equal(page.values.mana.textContent,'10');assert.equal(page.wallet.textContent,'60');
  finish(response(state()));await flush();
  assert.equal(page.wallet.textContent,'72');assert.equal(page.values.mana.textContent,'11');assert.equal(page.meters.mana.max,21);assert.equal(page.attack.disabled,false);
  assert.equal(page.requests[0].url,'/api/v1/me');assert.equal(page.requests[0].options.credentials,'same-origin');
});
test('stale or malformed state cannot rewind the resource header or quest eligibility',()=>{
  const page=browser(async()=>response(state()));page.apply(state());page.apply(state({stateVersion:4,gold:0,mana:0}));page.apply(state({stateVersion:undefined,gold:0}));
  assert.equal(page.wallet.textContent,'72');assert.equal(page.values.mana.textContent,'11');assert.equal(page.quest.disabled,false);assert.equal(page.quantityMenu.textContent,'Quantity controls','Level refresh must not replace a legacy marketplace control.');assert.equal(page.level.textContent,'2');
  page.apply(state({stateVersion:7,mana:0,spirit:0,quests:[{id:'border-patrol',ready:false}]}));assert.equal(page.quest.disabled,true);assert.equal(page.attack.disabled,true);
});
test('refreshing to the level cap preserves earned XP and removes next-level meters and unlocks',()=>{
  const page=browser(async()=>response(state()));
  page.apply(state({level:100,levelXp:4248,levelRequirement:4250}));
  assert.equal(page.xp.value,4248);assert.equal(page.xp.max,4250);
  page.apply(state({stateVersion:7,level:101,levelXp:0,levelRequirement:0,xp:185000,xpToNext:0}));
  assert.equal(page.capLabel.textContent,'MAX LEVEL');assert.equal(page.progressLevel.textContent,'101');
  assert.equal(page.xpDetail.textContent,'185,000 earned XP.');
  assert.equal(page.xpSummary['aria-label'],'Experience and skills');
  assert.ok(page.progressElements.every(element=>element.removed));
});
test('offline fetch errors preserve state and reconnect uses a bounded retry',async()=>{
  let online=false;const page=browser(async()=>{if(!online)throw new Error('offline');return response(state());});page.poll();await flush();
  assert.equal(page.wallet.textContent,'60');assert.match(page.status.textContent,/Connection interrupted/);
  page.poll();assert.equal(page.requests.length,1);online=true;page.tick(16000);await flush();assert.equal(page.wallet.textContent,'72');
});
test('Land polling supplies header state without a duplicate periodic request',()=>{
  const page=browser(async()=>response(state()),{land:true});page.poll();assert.equal(page.requests.length,0);page.apply(state());assert.equal(page.level.textContent,'2');
});
test('upcoming-payment header formats only authoritative purse amounts, including negative and zero',()=>{
  const page=browser(async()=>response(state()));
  page.apply(state({payment:{gold:125}}));assert.equal(page.hourly.textContent,'+125');assert.equal(page.hourly.dataset.flow,'positive');
  page.apply(state({stateVersion:7,payment:{gold:-40}}));assert.equal(page.hourly.textContent,'-40');assert.equal(page.hourly.dataset.flow,'negative');
  page.apply(state({stateVersion:8,payment:{gold:0}}));assert.equal(page.hourly.textContent,'0');assert.equal(page.hourly.dataset.flow,'neutral');
});

test('resource recovery cannot enable a server-ineligible defeated opponent',()=>{
  const page=browser(async()=>response(state()));page.attack.dataset.attackReady='false';
  page.apply(state({health:100,spirit:3}));page.tick(20000);assert.equal(page.attack.disabled,true);
});

test('even a stale future attack-ready timestamp cannot create an attack delay',()=>{
  const page=browser(async()=>response(state()));page.apply(state({attackReadyAt:'2099-01-01T00:00:00.000Z'}));assert.equal(page.attack.disabled,false);
});
test('the hourly deadline triggers an authenticated balance read from any screen without local gold arithmetic',async()=>{
  let finish;const page=browser(()=>new Promise(resolve=>{finish=resolve;}),{incomeNext:'2026-10-17T12:00:05.000Z'});
  page.timers.mana.dataset.next='';page.tick(5000);page.tick(1000);assert.equal(page.requests.length,1);assert.equal(page.wallet.textContent,'60');
  finish(response(state({land:{nextPaymentAt:'2026-10-17T13:00:05.000Z'}})));await flush();assert.equal(page.wallet.textContent,'72');
});
test('due resource and income checks delegate to one Land-owned request channel',()=>{
  const page=browser(async()=>response(state()),{land:true});let delegated=0;page.listeners.set('land-refresh',()=>delegated++);
  page.tick(5000);assert.equal(delegated,1);assert.equal(page.requests.length,0);
});
test('returning from the back-forward cache and online events refresh authoritative state',async()=>{
  const page=browser(async()=>response(state()));page.windowListeners.get('pageshow')({persisted:true});await flush();assert.equal(page.wallet.textContent,'72');
  page.tick(6000);page.windowListeners.get('online')();await flush();assert.equal(page.requests.length,2);
});

test('upcoming payment counts down from the server boundary without changing money or using the device wall clock',()=>{
 const page=browser(async()=>response(state()),{incomeNext:'2026-10-17T12:24:00.000Z'});page.timers.mana.dataset.next='';
 assert.equal(page.paymentTimer.textContent,'24 min');page.tick(60000);assert.equal(page.paymentTimer.textContent,'23 min');assert.equal(page.wallet.textContent,'60');assert.equal(page.requests.length,0);
 page.apply(state({payment:{gold:1250,nextAt:null},land:{nextPaymentAt:'2026-10-17T12:30:00.000Z'}}));assert.equal(page.paymentTimer.textContent,'No Land');
});
