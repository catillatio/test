(() => {
  let token = location.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) token = '';
  history.replaceState(null, '', location.pathname);

  document.addEventListener('DOMContentLoaded', () => {
    const form = document.querySelector('[data-recovery-form]');
    const status = document.querySelector('[data-recovery-status]');
    const button = form.querySelector('button');
    const password = document.getElementById('new-password');
    const confirmation = document.getElementById('confirm-password');
    function feedback(message) {
      status.textContent = message;
      status.hidden = !message;
    }
    function clear() {
      token = '';
      form.reset();
      button.disabled = true;
      feedback('Open your private recovery link to continue.');
    }
    window.addEventListener('pagehide', clear);
    if (!token) clear();
    else button.disabled = false;

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!token || button.disabled) return;
      if (password.value !== confirmation.value) {
        feedback('The passwords do not match.');
        confirmation.focus();
        return;
      }
      button.disabled = true;
      feedback('');
      try {
        const reply = await fetch(form.action, {
          method:'POST',
          credentials:'same-origin',
          referrerPolicy:'same-origin',
          headers:{'Content-Type':'application/json',Accept:'application/json'},
          body:JSON.stringify({
            csrf:form.elements.csrf.value,token,password:password.value,passwordConfirmation:confirmation.value,
          }),
        });
        if (reply.status === 204) {
          clear();
          location.replace('/login?passwordReset=1');
          return;
        }
        const {error} = await reply.json();
        if (error.code === 'RECOVERY_LINK_INVALID') {
          token = '';
          form.reset();
        }
        feedback(error.message);
      } catch {
        feedback('The connection was interrupted. Try signing in with the new password, or reopen your recovery link.');
      } finally {
        button.disabled = !token;
      }
    });
  }, {once:true});
})();
