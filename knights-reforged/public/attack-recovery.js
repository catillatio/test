const resources=document.querySelector('[data-realm-state]');
const attackPath='/game/battle/attack';
const firstReceiptRetryMs=2500, maxReceiptRetryMs=30000;
const forms=[...document.querySelectorAll('form[method="post"][action="'+attackPath+'"]')];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

if(resources?.dataset.characterId) installRecovery(resources.dataset.characterId);

function installRecovery(characterId){
  const key='kingdom-attack:'+characterId;
  let attack=null,requestInProgress=false,checkingReport=false,timer;
  let receiptRetryMs=firstReceiptRetryMs;
  const feedback=document.createElement('div');
  feedback.className='compact-help attack-feedback';
  feedback.hidden=true;
  const status=document.createElement('span');
  status.setAttribute('role','status');
  const retry=document.createElement('button');
  retry.type='button';
  retry.className='button button-outline';
  retry.textContent='Retry this attack';
  const report=document.createElement('a');
  report.className='text-link';
  report.textContent='Open battle report';
  feedback.append(status,' ',retry,' ',report);

  const field=(form,name)=>form.elements.namedItem(name)?.value;
  function read(){
    try{
      const value=JSON.parse(sessionStorage.getItem(key));
      if(uuid.test(value?.commandId)&&uuid.test(value.targetCharacterId)&&
        (!value.bountyId||uuid.test(value.bountyId))&&(!value.battleId||uuid.test(value.battleId)))return value;
    }catch{/* Storage can be unavailable. The ordinary form remains usable. */}
    return null;
  }
  function save(value){
    if(value)sessionStorage.setItem(key,JSON.stringify(value));
    else sessionStorage.removeItem(key);
    attack=value;
  }
  function refreshId(commandId){
    for(const form of forms){
      const input=form.elements.namedItem('commandId');
      if(input?.value===commandId)input.value=crypto.randomUUID();
    }
  }
  function show(message,identity,{canRetry=false,battleId}={}){
    for(const form of forms){
      form.toggleAttribute('data-attack-pending',!!attack);
      const button=form.querySelector('button[type="submit"]');
      if(attack)button?.setAttribute('aria-disabled','true');
      else button?.removeAttribute('aria-disabled');
    }
    const selected=forms.find(form=>field(form,'targetCharacterId')===identity?.targetCharacterId&&
      (field(form,'bountyId')||null)===(identity?.bountyId||null));
    if(selected){
      if(selected.nextElementSibling!==feedback)selected.after(feedback);
    }else if(!feedback.isConnected||feedback.parentElement!==document.querySelector('#main-content')){
      document.querySelector('#main-content').prepend(feedback);
    }
    status.textContent=message;
    retry.hidden=!canRetry;
    report.hidden=!battleId;
    if(battleId)report.href='/game/battles/'+battleId;
    feedback.hidden=!message;
  }
  async function openReport(value,{verifyDelivery=true,manual=false}={}){
    if(attack?.commandId!==value.commandId||checkingReport)return;
    const url='/game/battles/'+value.battleId;
    if(location.pathname===url&&document.getElementById('battle-outcome')){
      save(null);
      show('');
      return;
    }
    const link={battleId:value.battleId};
    const savedMessage='Battle recorded. Open its saved report.';
    show(value.reportAttempted||manual?savedMessage:'Battle recorded.',value,link);
    // A failed document navigation can leave a browser-owned error page.
    // On return, keep the saved link on screen until the player requests it.
    if((value.reportAttempted&&!manual)||document.hidden||!navigator.onLine)return;
    clearTimeout(timer);
    if(verifyDelivery){
      show('Battle recorded. Loading its report…',value,link);
      checkingReport=true;
      try{await request(url,{},'text/html');}
      catch{
        if(attack?.commandId===value.commandId&&!document.hidden){
          if(manual)show('Battle recorded. Its report is still unavailable. Try opening it again.',value,link);
          else{
            show('Battle recorded. Reconnecting to its report…',value,link);
            timer=setTimeout(()=>void openReport(value),2500);
          }
        }
        return;
      }finally{checkingReport=false;}
    }
    if(attack?.commandId!==value.commandId||document.hidden)return;
    try{
      save({...value,reportAttempted:true});
      if(location.pathname===url)location.reload();
      else location.assign(url);
    }catch{show(savedMessage,value,link);}
  }
  function resolved(value,result,verifyDelivery=true){
    if(uuid.test(result?.battleId)){
      refreshId(value.commandId);
      const committed={...value,battleId:result.battleId};
      save(committed);
      void openReport(committed,{verifyDelivery});
      return true;
    }
    if(result?.status==='rejected'&&typeof result.error?.message==='string'){
      save(null);
      refreshId(value.commandId);
      show('Attack rejected. '+result.error.message,value);
      return true;
    }
    return false;
  }
  async function request(url,options,accept='application/json'){
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const reply=await fetch(url,{...options,headers:{Accept:accept,'X-KR-Attack-Recovery':'1'},credentials:'same-origin',
        cache:'no-store',signal:controller.signal});
      if(accept==='application/json')return await reply.json();
      if(!reply.ok||reply.redirected)throw new Error('Battle report unavailable');
      await reply.arrayBuffer();
    }finally{clearTimeout(timeout);}
  }
  function scheduleCheck(){
    clearTimeout(timer);
    if(!attack||attack.battleId||document.hidden)return;
    timer=setTimeout(check,receiptRetryMs);
    receiptRetryMs=Math.min(receiptRetryMs*2,maxReceiptRetryMs);
  }
  async function check(){
    if(!attack||attack.battleId||requestInProgress||document.hidden)return;
    clearTimeout(timer);
    const value=attack;
    requestInProgress=true;
    retry.disabled=true;
    let result;
    try{
      result=await request('/api/v1/attack-receipts/'+value.commandId);
      if(attack?.commandId===value.commandId&&resolved(value,result))return;
    }catch{/* A missing or unreachable receipt can still be in flight. */}
    finally{requestInProgress=false;retry.disabled=false;}
    if(attack?.commandId!==value.commandId)return;
    const message=result?.error?.code==='SIGN_IN_REQUIRED'
      ? 'Attack outcome unknown. Sign in again to continue checking.'
      : 'Attack outcome unknown. Checking for your result. You can retry this same attack.';
    show(message,value,{canRetry:true});
    scheduleCheck();
  }
  async function submit(value,verifyDelivery=false){
    const csrf=document.body.dataset.attackCsrf;
    const body=new URLSearchParams({commandId:value.commandId,targetCharacterId:value.targetCharacterId,csrf});
    if(value.bountyId)body.set('bountyId',value.bountyId);
    clearTimeout(timer);
    receiptRetryMs=firstReceiptRetryMs;
    requestInProgress=true;
    show('Attack submitted. Resolving battle…',value);
    try{
      const result=await request(attackPath,{method:'POST',body});
      if(attack?.commandId!==value.commandId)return;
      if(result.commandId===value.commandId&&resolved(value,result,verifyDelivery))return;
      if(result.error?.code==='COMMAND_CONFLICT'){
        resolved(value,{status:'rejected',error:{message:result.error.message}});
        return;
      }
    }catch{/* Keep the original identity even if the response never arrives. */}
    finally{requestInProgress=false;}
    if(attack?.commandId!==value.commandId)return;
    show('Checking whether your attack went through…',value);
    void check();
  }
  function resume(){
    const saved=read();
    if(!saved){
      if(attack){clearTimeout(timer);refreshId(attack.commandId);attack=null;show('');}
      return;
    }
    if(attack?.commandId!==saved.commandId)receiptRetryMs=firstReceiptRetryMs;
    attack=saved;
    if(saved.battleId)void openReport(saved);
    else if(!requestInProgress){
      show('Checking whether your attack went through…',saved);
      void check();
    }
  }

  for(const form of forms)form.addEventListener('submit',event=>{
    if(event.defaultPrevented)return;
    if(attack){event.preventDefault();return;}
    const commandId=field(form,'commandId'),targetCharacterId=field(form,'targetCharacterId');
    const bountyId=field(form,'bountyId');
    if(!uuid.test(commandId)||!uuid.test(targetCharacterId)||!crypto.randomUUID)return;
    const value={commandId,targetCharacterId,...(bountyId?{bountyId}:{})};
    try{save(value);}catch{return;}
    event.preventDefault();
    void submit(value);
  });
  retry.addEventListener('click',()=>{if(attack&&!attack.battleId&&!requestInProgress)void submit(attack,true);});
  report.addEventListener('click',event=>{
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||!attack?.battleId)return;
    event.preventDefault();
    void openReport(attack,{manual:true});
  });
  window.addEventListener('online',resume);
  window.addEventListener('pageshow',event=>{if(event.persisted)resume();});
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)clearTimeout(timer);
    else resume();
  });
  resume();
}
