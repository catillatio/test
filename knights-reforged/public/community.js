import './attack-recovery.js?v=2';

// Presentation only. Every submitted command is still validated and committed
// on the server. Reusing a submitted form ID returns the same saved transaction.
document.querySelectorAll('form[method="post"]').forEach(form=>{
  form.addEventListener('submit',event=>{
    if(event.defaultPrevented)return;
    if(form.matches('[data-sound-settings]')&&form.dataset.autosave==='ready')return;
    if(form.dataset.submitting==='true'){event.preventDefault();return;}
    form.dataset.submitting='true';form.setAttribute('aria-busy','true');const feedback=document.querySelector('[data-action-feedback]');if(feedback)feedback.textContent=/battle\/attack/.test(form.action)?'Resolving battle…':/quests.*run/.test(form.action)?'Completing quest…':/buy|sell/.test(form.action)?'Updating your holdings…':'Completing action…';
    // Do not disable the successful submitter or change hidden fields here.
    // Native navigation, validation, cookies and CSRF keep their usual behavior.
  });
});
window.addEventListener('pageshow',()=>document.querySelectorAll('form[data-submitting]').forEach(form=>{delete form.dataset.submitting;form.removeAttribute('aria-busy');const feedback=document.querySelector('[data-action-feedback]');if(feedback)feedback.textContent='';}));
const target=document.querySelector('[data-combat-target]');
if(target){
  let pending=false;
  async function refreshCombat(){
    if(pending||document.hidden)return;pending=true;
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10000);
    try{
      const bounty=target.querySelector('input[name="bountyId"]')?.value;
      const response=await fetch('/api/v1/players/'+encodeURIComponent(target.dataset.combatTarget)+'/combat'+(bounty?'?bountyId='+encodeURIComponent(bounty):''),{credentials:'same-origin',cache:'no-store',signal:controller.signal});
      if(!response.ok)return;
      const payload=await response.json(),combat=payload.combatTarget;
      const button=target.querySelector('button[data-attack-ready]');
      target.querySelector('[data-target-health]').textContent=String(combat.health);target.querySelector('[data-target-max-health]').textContent=String(combat.maxHealth);
      const meter=target.querySelector('[data-target-meter]');meter.max=combat.maxHealth;meter.value=combat.health;
      button.dataset.attackReady=combat.eligible?'true':'false';button.disabled=!combat.allowed;
      target.querySelector('[data-combat-restriction]').textContent=combat.reason||(target.closest('.resolved-battle')?'Ready to attack.':'Ready. Each attack costs 1 Stamina.');
      document.dispatchEvent(new CustomEvent('realm-state',{detail:payload.state}));
    }catch{/* Resource refresh displays connection failures; never guess eligibility. */}
    finally{clearTimeout(timeout);pending=false;}
  }
  setInterval(refreshCombat,10000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refreshCombat();});
}
