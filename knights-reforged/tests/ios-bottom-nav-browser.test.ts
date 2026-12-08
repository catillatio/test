import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {chromium, devices, webkit, type Browser, type Locator, type Page} from 'playwright-core';
import {realm, testDatabaseUrl} from './helpers.js';

const iosRule='@supports (-webkit-touch-callout: none) and (height: 100dvh)';
const screens=[
  {name:'land', path:'/game/land', controls:['#property-smallholding button[aria-label^="Buy "]','#property-smallholding button[aria-label^="Sell "]']},
  {name:'armory', path:'/game/armory', controls:['#item-ash-spear button[aria-label^="Buy "]','#item-ash-spear button[aria-label^="Sell "]']},
  {name:'army', path:'/game/army?tab=recruit', controls:['.army-tabs a[href="/game/army?tab=recruit"]','form[action="/game/army/invite-code"] button[type="submit"]']},
  {name:'quests', path:'/game/quests?area=all', controls:['[data-quest-run="border-patrol"]']},
  {name:'battle', path:'/game/battle', controls:['button[data-attack-ready="true"]']}
];
const viewportSizes=[{width:390,height:844},{width:390,height:724},{width:844,height:390},{width:390,height:844}];
const insetFixture=`
:root { --nav-test-bottom: 34px; --nav-test-side: 0px; }
@media (orientation: landscape) { :root { --nav-test-bottom: 21px; --nav-test-side: 44px; } }
`;
const closeTo=(actual:number,expected:number,message:string)=>assert.ok(Math.abs(actual-expected)<=1,`${message}: ${actual} vs ${expected}`);

async function readDock(page:Page){
  return page.evaluate(()=>{
    const nav=document.querySelector<HTMLElement>('.primary-nav')!;
    const column=document.querySelector<HTMLElement>('.page-column')!;
    const rect=nav.getBoundingClientRect(), viewport=window.visualViewport!, navStyle=getComputedStyle(nav);
    const links=[...nav.querySelectorAll('a')];
    return {top:rect.top,bottom:rect.bottom,columnBottom:column.getBoundingClientRect().bottom,
      viewportBottom:viewport.offsetTop+viewport.height,position:navStyle.position,
      rootScroll:window.scrollY,contentScroll:column.scrollTop,
      containedOverscroll:getComputedStyle(column).overscrollBehaviorY==='contain',
      insets:[navStyle.paddingBottom,navStyle.paddingLeft,navStyle.paddingRight].map(Number.parseFloat),
      tabs:links.map(a=>a.dataset.notificationTab),tappable:links.every(link=>{
        const {x,y,width,height}=link.getBoundingClientRect();
        return link.contains(document.elementFromPoint(x+width/2,y+height/2));
      })};
  });
}

async function assertReachable(control:Locator){
  assert.ok(await control.isEnabled());
  await control.scrollIntoViewIfNeeded();
  const result=await control.evaluate(element=>{
    const rect=element.getBoundingClientRect(),nav=document.querySelector('.primary-nav')!.getBoundingClientRect();
    return {rect:{top:rect.top,bottom:rect.bottom},navTop:nav.top,
      actualTarget:element.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))};
  });
  assert.ok(result.rect.top>=-1&&result.rect.bottom<=result.navTop+1&&result.actualTarget,JSON.stringify(result));
}

test('the iOS dock stays below the native scroll area through scroll, resize and rotation', {skip:!testDatabaseUrl, timeout:90000}, async()=>{
  const engine=process.env.KC_IOS_NAV_BROWSER==='webkit'?'webkit':'chromium';
  const screenshots=process.env.KC_IOS_NAV_EVIDENCE_DIR;
  const r=await realm({isolated:true});
  let browser:Browser|undefined;
  try {
    browser=await (engine==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE??'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']}));
    const actor=await r.player('Navigation Knight');
    await r.prepare(actor,5000);
    await r.ok(actor,'/api/v1/tutorial',{action:'skip'});
    await r.ok(actor,'/api/v1/land/purchases',{propertyId:'smallholding',quantity:1});
    await r.ok(actor,'/api/v1/inventory/purchases',{itemId:'ash-spear',quantity:1});
    for(let i=1;i<=5;i++)await r.player('Navigation Rival '+i);
    const origin=await r.app.listen({host:'127.0.0.1',port:0});
    const css=await readFile('public/realm-iron-brass.css','utf8');
    const options={reducedMotion:'reduce' as const};
    if(screenshots)await mkdir(screenshots,{recursive:true});
    async function signedIn(page:Page){
      await page.context().addCookies([{name:'kr_session',value:actor.cookie.split('=')[1]!,url:origin,httpOnly:true,sameSite:'Lax'}]);
    }

    const phone=await browser.newContext({...devices['iPhone 15'],...options});
    const page=await phone.newPage();
    page.setDefaultTimeout(6000);
    const nativeIosRule=await page.evaluate(()=>CSS.supports('(-webkit-touch-callout: none) and (height: 100dvh)'));
    // Linux browser runners do not expose iOS-only environment values. Apply the
    // same production declarations and emulate portrait and landscape insets.
    await phone.route('**/assets/realm-iron-brass.css?*',route=>route.fulfill({contentType:'text/css',body:
      (nativeIosRule?css:css.replace(iosRule,'@supports (height: 100dvh)'))
        .replaceAll('env(safe-area-inset-bottom)','var(--nav-test-bottom)')
        .replaceAll(/env\(safe-area-inset-(left|right)\)/g,'var(--nav-test-side)')+insetFixture}));
    await signedIn(page);
    for(const screen of screens){
      await page.setViewportSize(viewportSizes[0]!);
      assert.equal((await page.goto(origin+screen.path))?.status(),200,screen.path);
      if(screen.name==='land'&&engine==='chromium'){
        await page.mouse.move(195,240);
        await page.mouse.wheel(0,450);
        await page.waitForFunction(()=>window.scrollY>0||!!document.querySelector('.page-column')?.scrollTop);
      }
      let scrolled=false;
      for(const size of viewportSizes){
        await page.setViewportSize(size);
        await page.evaluate(()=>{
          const column=document.querySelector<HTMLElement>('.page-column')!;
          const scrollArea=getComputedStyle(column).overflowY==='auto'?column:document.scrollingElement!;
          scrollArea.scrollTo({top:scrollArea.scrollHeight+1000});
        });
        const dock=await readDock(page);
        if(screenshots&&screen.name==='land'&&size===viewportSizes[0]){
          console.log(JSON.stringify({engine,version:browser.version(),nativeIosRule,screen:screen.name,dock}));
          await page.screenshot({path:join(screenshots,'land-scrolled.png'),scale:'css'});
        }
        assert.equal(dock.position,'relative',JSON.stringify(dock));
        assert.equal(dock.rootScroll,0,screen.name);
        assert.ok(dock.containedOverscroll);
        assert.deepEqual(dock.insets,size.width>size.height?[21,44,44]:[34,3,3]);
        closeTo(dock.bottom,dock.viewportBottom,screen.name+' viewport bottom');
        closeTo(dock.columnBottom,dock.top,screen.name+' content boundary');
        assert.deepEqual(dock.tabs,['home','quests','battle','armory','army']);
        assert.ok(dock.tappable,screen.name+' navigation hit targets');
        scrolled ||= dock.contentScroll>0;
      }
      assert.ok(scrolled,screen.name+' must exercise native content scrolling');
      for(const selector of screen.controls)await assertReachable(page.locator(selector).first());
    }
    await Promise.all([page.waitForURL(origin+'/game/armory'),page.locator('.primary-nav [data-notification-tab="armory"]').tap()]);
    await page.goto(origin+'/game/land#property-smallholding');
    const anchor=await page.locator('#property-smallholding').boundingBox();
    assert.ok(anchor&&anchor.y>=0&&anchor.y<(await readDock(page)).top,'the native Land anchor scrolls into the content pane');
    if(screenshots)await page.screenshot({path:join(screenshots,'land-controls.png'),scale:'css'});
    await phone.close();

    for(const client of [devices['Pixel 7'],{viewport:{width:1280,height:800}}]){
      const context=await browser.newContext({...client,...options});
      const ordinary=await context.newPage();
      await signedIn(ordinary);
      assert.equal((await ordinary.goto(origin+'/game/land'))?.status(),200);
      await ordinary.evaluate(()=>window.scrollTo(0,500));
      const dock=await readDock(ordinary);
      assert.equal(dock.position,'fixed');
      assert.ok(dock.rootScroll>0&&dock.contentScroll===0&&dock.tappable);
      closeTo(dock.bottom,dock.viewportBottom,'existing viewport-fixed layout');
      await context.close();
    }
  } finally {
    await browser?.close();
    await r.close();
  }
});
