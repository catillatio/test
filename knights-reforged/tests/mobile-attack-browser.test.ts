import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,devices,type APIResponse,type Browser,type Locator,type Page} from 'playwright-core';
import test from 'node:test';
import {realm,testDatabaseUrl,type Player} from './helpers.js';

const skip=!testDatabaseUrl;
const origin='http://localhost:3000';
const attackPath='**/game/battle/attack';
const rivalButton=(name:string)=>'button[aria-label="Attack '+name+'"]';
const fixture=()=>realm({isolated:true,clock:()=>new Date('2036-04-01T00:00:00Z')});
type Realm=Awaited<ReturnType<typeof fixture>>;
function deferred(){
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}
async function browser(){
  return chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE??'/usr/bin/chromium',args:['--no-sandbox']});
}
async function phone(engine:Browser,actor:Player,record=false){
  const dir=record?process.env.KR_ATTACK_VIDEO_DIR:undefined;
  const context=await engine.newContext({...devices['iPhone 13'],viewport:{width:390,height:844},
    ...(dir?{recordVideo:{dir,size:{width:390,height:844}}}:{})});
  await context.addCookies([{name:'kr_session',value:actor.cookie.split('=')[1]!,url:origin,httpOnly:true,sameSite:'Lax'}]);
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(origin+'/game/battle');
  return page;
}
async function receipt(r:Realm, actor:Player, commandId:string){
  return (await r.db.query('SELECT kind,result FROM command_receipts WHERE account_id=$1 AND command_id=$2',
    [actor.accountId,commandId])).rows[0];
}
async function snapshot(r:Realm,a:Player,b:Player){
  const stats=(await r.db.query('SELECT c.id,c.health,c.spirit,c.xp,w.balance FROM characters c JOIN wallets w ON w.character_id=c.id WHERE c.id=ANY($1::uuid[])',[[a.id,b.id]])).rows;
  const battles=(await r.db.query('SELECT id,result FROM battles WHERE attacker_id=$1 ORDER BY id',[a.id])).rows;
  return {actor:stats.find(s=>s.id===a.id)!,rival:stats.find(s=>s.id===b.id)!,battles};
}
async function caption(page:Page,text:string){
  if(!process.env.KR_ATTACK_VIDEO_DIR)return;
  await page.evaluate(label=>{
    let banner=document.getElementById('attack-demo-caption');
    if(!banner){
      banner=document.createElement('p');
      banner.id='attack-demo-caption';
      Object.assign(banner.style,{position:'fixed',inset:'8px 8px auto',padding:'8px',
        background:'#17120d',color:'#ffdc91',font:'bold 14px sans-serif',textAlign:'center',
        border:'1px solid #8b6846',zIndex:'9999',pointerEvents:'none'});
      document.body.append(banner);
    }
    banner.textContent=label;
  },text);
}
async function tapDespitePending(button:Locator){
  await button.scrollIntoViewIfNeeded();
  const rect=await button.boundingBox();
  assert.ok(rect);
  await button.page().touchscreen.tap(rect.x+rect.width/2,rect.y+rect.height/2);
}

test('touches share the pending attack and a committed response lost in transit opens the original report', {skip,timeout:60000},async()=>{
  const r=await fixture();
  let b:Browser|undefined;
  const release=deferred();
  try{
    const a=await r.player('Cedar Knight'), rival=await r.player('Amber Rival');
    await r.player('Bronze Rival');
    await r.app.listen({host:'127.0.0.1',port:3000});
    b=await browser();
    const p=await phone(b,a,true);
    const recording=!!process.env.KR_ATTACK_VIDEO_DIR;
    const committed=deferred();
    const posts:string[]=[];
    const receiptGets:string[]=[],reportGets:boolean[]=[];
    p.on('request',request=>{
      const path=new URL(request.url()).pathname;
      if(path.startsWith('/api/v1/attack-receipts/'))receiptGets.push(path);
      if(path.startsWith('/game/battles/'))reportGets.push(request.isNavigationRequest());
    });
    let battleId:string|undefined;
    const before=await snapshot(r,a,rival);
    await p.route(attackPath,async route=>{
      const id=new URLSearchParams(route.request().postData()!).get('commandId')!;
      posts.push(id);
      if(posts.length>1){await route.continue();return;}
      await release.promise;
      const response=await route.fetch();
      assert.equal(response.status(),200);
      const result=await receipt(r,a,id);
      assert.ok(result);
      assert.equal(result.kind,'attack');
      battleId=result.result.battleId;
      assert.equal((await response.json()).battleId,battleId);
      assert.equal((await snapshot(r,a,rival)).battles[0]?.id,battleId);
      await caption(p,'Simulated lost response · battle already committed');
      if(recording)await delay(1000);
      await route.abort();
      committed.resolve();
    });
    const button=p.locator(rivalButton('Amber Rival')),other=p.locator(rivalButton('Bronze Rival'));
    const background=(control:Locator)=>control.evaluate(node=>getComputedStyle(node).backgroundImage);
    const idle=[await background(button),await background(other)];
    await caption(p,'Mobile emulation · delayed attack POST');
    await button.tap();
    const row=button.locator('xpath=ancestor::article');
    const feedback=row.getByRole('status',{name:''});
    await feedback.filter({hasText:'Attack submitted'}).waitFor();
    const bounds=await feedback.filter({hasText:'Attack submitted'}).boundingBox();
    assert.ok(bounds&&bounds.y>=0&&bounds.y+bounds.height<=844);
    for(const [index,control] of [button,other].entries()){
      assert.equal(await control.getAttribute('aria-disabled'),'true');
      assert.equal(await control.getAttribute('disabled'),null);
      assert.notEqual(await background(control),idle[index]);
      assert.equal(await control.evaluate(node=>getComputedStyle(node).cursor),'not-allowed');
    }
    await caption(p,'Both attack controls visibly unavailable · one pending attack');
    await tapDespitePending(button);
    await tapDespitePending(other);
    assert.equal(posts.length,1);
    assert.deepEqual(await snapshot(r,a,rival),before);
    if(recording)await delay(900);
    release.resolve();
    await committed.promise;
    await p.waitForURL(origin+'/game/battles/'+battleId);
    await p.locator('#battle-outcome').waitFor();
    await caption(p,'The original report opened automatically');
    assert.equal(posts.length,1);
    const state=await snapshot(r,a,rival), result=state.battles[0]!.result;
    assert.equal(state.battles.length,1);
    assert.equal(state.actor.spirit,before.actor.spirit-1);
    assert.equal(state.actor.health,result.attackerHealthAfter);
    assert.equal(state.rival.health,result.defenderHealthAfter);
    assert.equal(state.actor.xp,before.actor.xp+result.attackerXp);
    assert.equal(state.actor.balance,before.actor.balance+result.loot);
    if(recording)await delay(1700);
    const receiptCount=receiptGets.length,reportCount=reportGets.length;
    await p.getByRole('button',{name:'Attack Again',exact:true}).tap();
    await p.waitForURL(url=>url.pathname.startsWith('/game/battles/')&&!url.pathname.endsWith(battleId!));
    assert.equal(receiptGets.length,receiptCount);
    assert.deepEqual(reportGets.slice(reportCount),[true],'ordinary success opens the report directly');
    assert.equal(posts.length,2);
    assert.notEqual(posts[0],posts[1]);
    assert.equal((await snapshot(r,a,rival)).battles.length,2);
    await caption(p,'Attack Again · new command and battle');
    if(recording)await delay(1700);
    const video=p.video();
    await p.context().close();
    if(video)console.log('Mobile recording '+await video.path());
  }finally{release.resolve();await b?.close();await r.close();}
});

test('an interrupted request survives reload and page return, retries the same intent and automatically resumes an interrupted report', {skip,timeout:65000},async()=>{
  const r=await fixture();
  let b:Browser|undefined;
  try{
    const a=await r.player('Ash Knight'),rival=await r.player('Silver Rival');
    await r.app.listen({host:'127.0.0.1',port:3000});
    b=await browser();
    const p=await phone(b,a);
    const posts:string[]=[];
    let blockedReport:string|undefined;
    const before=await snapshot(r,a,rival);
    await p.route(attackPath,async route=>{
      const id=new URLSearchParams(route.request().postData()!).get('commandId')!;
      posts.push(id);
      if(posts.length===1)await route.abort();
      else await route.continue();
    });
    await p.route('**/game/battles/*',async route=>{
      if(!blockedReport){blockedReport=route.request().url();await route.abort();}
      else await route.continue();
    });
    await p.locator(rivalButton('Silver Rival')).tap();
    await p.getByText('Attack outcome unknown.',{exact:false}).waitFor();
    assert.deepEqual(await snapshot(r,a,rival),before);
    assert.equal(await receipt(r,a,posts[0]!),undefined);
    await p.reload();
    await p.getByRole('button',{name:'Retry this attack'}).waitFor();
    await p.getByRole('navigation',{name:'Primary navigation'}).getByRole('link',{name:'Quests'}).tap();
    await p.waitForURL('**/game/quests');
    await p.goBack();
    await p.getByRole('button',{name:'Retry this attack'}).waitFor();
    const lifecycle=await p.context().newCDPSession(p);
    await lifecycle.send('Page.setWebLifecycleState',{state:'frozen'});
    await lifecycle.send('Page.setWebLifecycleState',{state:'active'});
    // Exercise the resumed visibility handler. No second POST may be issued
    // by reload, history navigation, background/foreground or online events.
    await p.evaluate(()=>{
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    assert.equal(posts.length,1);
    const reportFailure=p.waitForEvent('requestfailed',{predicate:req=>req.url()===blockedReport});
    await p.getByRole('button',{name:'Retry this attack'}).tap();
    await reportFailure;
    assert.equal(posts.length,2);
    assert.equal(posts[0],posts[1]);
    const committed=await receipt(r,a,posts[0]!);
    assert.ok(committed?.result?.battleId);
    assert.equal(p.url(),origin+'/game/battle');
    await p.waitForURL(origin+'/game/battles/'+committed.result.battleId);
    await p.locator('#battle-outcome').waitFor();
    const state=await snapshot(r,a,rival);
    assert.equal(state.battles.length,1);
    assert.equal(state.actor.spirit,before.actor.spirit-1);
    assert.equal(posts.length,2);
    await p.context().close();
  }finally{await b?.close();await r.close();}
});

test('a browser disconnect before commit leaves the in-flight receipt unknown until the original battle commits', {skip,timeout:55000},async()=>{
  const r=await fixture();
  let b:Browser|undefined;
  const connectionLost=deferred();
  const forwardFinished=deferred();
  try{
    const a=await r.player('Pine Knight'),rival=await r.player('Winter Rival');
    await r.app.listen({host:'127.0.0.1',port:3000});
    b=await browser();
    const p=await phone(b,a);
    const before=await snapshot(r,a,rival);
    const lock=await r.db.connect();
    let commandId='';
    let forwarded:APIResponse|undefined;
    try{
      await lock.query('BEGIN');
      const {pid}=(await lock.query('SELECT pg_backend_pid() AS pid')).rows[0]!;
      await lock.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE',[a.id]);
      await p.route(attackPath,async route=>{
        commandId=new URLSearchParams(route.request().postData()!).get('commandId')!;
        const receiving=route.fetch({timeout:12000});
        try{
          await connectionLost.promise;
          await route.abort();
          forwarded=await receiving;
        }finally{forwardFinished.resolve();}
      });
      await p.locator(rivalButton('Winter Rival')).tap();
      const end=performance.now()+5000;
      while(!(await r.db.query('SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0]!.waiting){
        assert.ok(performance.now()<end,'server reached the fixture lock before browser abort');
        await delay(20);
      }
      connectionLost.resolve();
      await p.getByRole('button',{name:'Retry this attack'}).waitFor();
      assert.ok(commandId);
      assert.equal(await receipt(r,a,commandId),undefined);
      assert.deepEqual(await snapshot(r,a,rival),before);
    }finally{
      connectionLost.resolve();
      await lock.query('ROLLBACK');
      lock.release();
    }
    await Promise.race([forwardFinished.promise,delay(12500)]);
    assert.equal(forwarded?.status(),200);
    const saved=await receipt(r,a,commandId);
    assert.ok(saved?.result?.battleId);
    await p.waitForURL(origin+'/game/battles/'+saved.result.battleId);
    const after=await snapshot(r,a,rival);
    assert.equal(after.battles.length,1);
    assert.equal(after.actor.spirit,before.actor.spirit-1);
    await p.context().close();
  }finally{connectionLost.resolve();await b?.close();await r.close();}
});

test('a failed final report navigation returns to a saved battle without submitting it again', {skip,timeout:60000},async()=>{
  const r=await fixture();
  let b:Browser|undefined;
  try{
    const a=await r.player('Oak Knight'),rival=await r.player('Copper Rival');
    await r.app.listen({host:'127.0.0.1',port:3000});
    b=await browser();
    const p=await phone(b,a,true);
    const recording=!!process.env.KR_ATTACK_VIDEO_DIR;
    const lifecycle=await p.context().newCDPSession(p);
    const navigationFailed=deferred();
    await lifecycle.send('Page.enable');
    lifecycle.on('Page.frameNavigated',({frame})=>{
      if(frame.unreachableUrl?.startsWith(origin+'/game/battles/'))navigationFailed.resolve();
    });
    const before=await snapshot(r,a,rival);
    const posts:string[]=[];
    let probes=0,navigations=0,denyProbe=false,allowNavigation=false;
    await p.route(attackPath,async route=>{
      posts.push(new URLSearchParams(route.request().postData()!).get('commandId')!);
      const response=await route.fetch();
      assert.equal(response.status(),200);
      await route.abort();
    });
    await p.route('**/game/battles/*',async route=>{
      if(route.request().isNavigationRequest()){
        navigations++;
        if(!allowNavigation){await route.abort();return;}
        await route.continue();
        return;
      }
      probes++;
      if(denyProbe){await route.abort();return;}
      const response=await route.fetch();
      assert.equal(response.status(),200);
      assert.match(await response.text(),/id="battle-outcome"/);
      await route.fulfill({response});
    });
    await caption(p,'Simulated lost response, then failed report navigation');
    await p.locator(rivalButton('Copper Rival')).tap();
    await navigationFailed.promise;
    const saved=await receipt(r,a,posts[0]!);
    assert.ok(saved?.result?.battleId);
    assert.equal(probes,1);
    assert.ok(navigations>=1);
    console.log('Reproduced a browser error document after a successful report probe');
    if(recording)await delay(1300);

    // The CDP commit can arrive before Chromium finishes switching to the error document.
    await p.waitForURL('chrome-error://chromewebdata/',{waitUntil:'load'});
    await p.goBack({waitUntil:'commit'});
    await p.getByText('Battle recorded. Open its saved report.',{exact:true}).waitFor();
    await caption(p,'Back in the game · the saved battle is ready to reopen');
    assert.equal(p.url(),origin+'/game/battle');
    assert.equal(probes,1,'returning to the game does not start a report probe');
    // Chromium can retry its own error page before the player goes Back.
    const navigationsOnReturn=navigations;
    assert.equal(await p.getByRole('button',{name:'Retry this attack'}).count(),0);
    if(recording)await delay(1300);

    denyProbe=true;
    const link=p.getByRole('link',{name:'Open battle report'});
    await link.tap();
    await p.getByText('Battle recorded. Its report is still unavailable.',{exact:false}).waitFor();
    await caption(p,'Report still unavailable · the game page stays open');
    assert.equal(p.url(),origin+'/game/battle');
    assert.equal(navigations,navigationsOnReturn);
    if(recording)await delay(1300);

    denyProbe=false;
    allowNavigation=true;
    await link.tap();
    await p.waitForURL(origin+'/game/battles/'+saved.result.battleId);
    await p.locator('#battle-outcome').waitFor();
    await p.waitForFunction(id=>sessionStorage.getItem('kingdom-attack:'+id)===null,a.id);
    assert.equal(probes,3);
    assert.equal(navigations,navigationsOnReturn+1);
    assert.equal(posts.length,1);
    const after=await snapshot(r,a,rival);
    assert.equal(after.battles.length,1);
    assert.equal(after.actor.spirit,before.actor.spirit-1);
    const battle=after.battles[0]!;
    assert.equal(battle.id,saved.result.battleId);
    assert.equal(after.actor.xp,before.actor.xp+battle.result.attackerXp);
    assert.equal(after.actor.balance,before.actor.balance+battle.result.loot);
    await caption(p,'Same report · one attack, one set of rewards');
    if(recording)await delay(1700);
    const video=p.video();
    await p.context().close();
    if(video)console.log('Mobile report recovery recording '+await video.path());
  }finally{await b?.close();await r.close();}
});

test('unknown receipts back off to 30 seconds and reconnect without polling overlap or another POST', {skip,timeout:60000},async()=>{
  const r=await fixture();
  let b:Browser|undefined;
  const reconnectStarted=deferred(),reconnectReply=deferred();
  try{
    const a=await r.player('Hawthorn Knight'),rival=await r.player('Iron Rival');
    await r.app.listen({host:'127.0.0.1',port:3000});
    b=await browser();
    const p=await phone(b,a);
    await p.clock.install({time:new Date('2036-04-01T00:00:00Z')});
    await p.clock.pauseAt(new Date('2036-04-01T00:00:10Z'));
    let holdCheck=false;
    const posts:string[]=[],checks:string[]=[];
    await p.route(attackPath,async route=>{
      posts.push(new URLSearchParams(route.request().postData()!).get('commandId')!);
      await route.abort();
    });
    await p.route('**/api/v1/attack-receipts/*',async route=>{
      checks.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
      if(holdCheck){reconnectStarted.resolve();await reconnectReply.promise;}
      await route.continue();
    });
    const nextReceipt=()=>p.waitForResponse(response=>response.url().includes('/api/v1/attack-receipts/'));
    const retry=p.locator('.attack-feedback button:enabled');
    const first=nextReceipt();
    await p.locator(rivalButton('Iron Rival')).evaluate((button:HTMLButtonElement)=>button.click());
    assert.deepEqual(await (await first).json(),{status:'unknown'});
    await retry.waitFor();
    assert.equal(checks.length,1);

    const gaps=[2500,5000,10000,20000,30000,30000];
    for(const [index,gap] of gaps.entries()){
      await p.clock.runFor(gap-1);
      assert.equal(checks.length,index+1,'no receipt request before '+gap+' ms');
      const next=nextReceipt();
      await p.clock.runFor(1);
      assert.deepEqual(await (await next).json(),{status:'unknown'});
      await retry.waitFor();
      assert.equal(checks.length,index+2);
    }
    holdCheck=true;
    const next=nextReceipt();
    await p.evaluate(()=>window.dispatchEvent(new Event('online')));
    await reconnectStarted.promise;
    await p.evaluate(()=>{
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(checks.length,gaps.length+2);
    reconnectReply.resolve();
    assert.deepEqual(await (await next).json(),{status:'unknown'});
    await retry.waitFor();
    assert.equal(posts.length,1);
    assert.ok(checks.every(id=>id===posts[0]));
    assert.equal(await receipt(r,a,posts[0]!),undefined);
    assert.equal((await snapshot(r,a,rival)).battles.length,0);
    await p.context().close();
  }finally{reconnectReply.resolve();await b?.close();await r.close();}
});
