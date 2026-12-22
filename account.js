/* TimePuncher account page UI. */
(function(){'use strict';
var $=function(s,el){return (el||document).querySelector(s)};
var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
function msg(el,text,bad){el.textContent=text||'';el.classList.toggle('error',!!bad)}
function busy(form,on){form.querySelectorAll('button,input').forEach(function(b){b.disabled=on})}
function start(){
  var A=window.TPAuth,box=$('#acct');
  if(!A){box.innerHTML='<p class="notice">Accounts could not load. Check your connection and reload the page. Every tool still works without an account.</p>';return}
  var tab='signin';
  function when(t){if(!t)return 'not yet';var d=new Date(t);return d.toLocaleDateString('en-US',{month:'short',day:'numeric'})+' at '+d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}
  function render(st){
    if(st.recovery&&st.user){box.innerHTML='<form class="acct-card" id="f-newpw"><h2>Choose a new password</h2><label class="field"><span>New password</span><input type="password" name="pw" minlength="8" required autocomplete="new-password"></label><div class="actions"><button class="primary" type="submit">Save new password</button></div><p class="acct-msg" role="status" aria-live="polite"></p></form>';
      var f=$('#f-newpw');f.onsubmit=async function(e){e.preventDefault();busy(f,true);try{await A.updatePassword(f.pw.value);}catch(err){busy(f,false);msg($('.acct-msg',f),err.message,true)}};return}
    if(st.user){
      var label={synced:'Synced',syncing:'Syncing…',offline:'Offline. Changes are saved on this device and will sync when you reconnect.',error:'Sync problem: '+(st.error||'unknown')}[st.state]||st.state;
      box.innerHTML='<div class="acct-card"><h2>Your account</h2><p class="acct-who">Signed in as <strong>'+esc(st.user.email)+'</strong></p>'+
      '<div class="acct-sync"><span class="status-dot"></span><span data-sync-label>'+esc(label)+'</span></div><p class="form-note">Last synced: <span data-sync-last>'+esc(when(st.last))+'</span>'+(st.keys?' · '+st.keys+' saved item'+(st.keys===1?'':'s'):'')+'</p>'+
      '<p>Your data syncs across devices. Shifts, project time, focus sessions, timesheets and weekly plans you save in the tracking tools are backed up to your account and merged on every device you sign in on. The newest change wins.</p>'+
      '<div class="actions"><button class="primary" type="button" data-act="sync">Sync now</button><button class="secondary" type="button" data-act="backup">Download backup of this device</button>'+(A.backupAvailable()?'<button class="secondary" type="button" data-act="presync">Download pre-sync backup</button>':'')+'<button class="secondary" type="button" data-act="signout">Sign out</button></div><p class="acct-msg" role="status" aria-live="polite"></p></div>'+
      '<div class="acct-card acct-danger"><h2>Delete your cloud data</h2><p>Signing out keeps your data on this device. To remove it from our servers, delete your cloud data (you stay signed in and this device keeps its copy) or delete your account entirely (your account and all synced data are erased; data on this device is kept). If you manage a team, deleting your account also deletes the team and cancels its paid plan right away.</p><div class="actions"><button class="secondary" type="button" data-act="clear">Delete cloud data</button><button class="secondary danger" type="button" data-act="delete">Delete account</button></div></div>';
      var m=$('.acct-msg',box);
      box.querySelectorAll('[data-act]').forEach(function(b){b.onclick=async function(){var a=b.getAttribute('data-act');try{
        if(a==='sync'){msg(m,'Syncing…');await A.syncNow();msg(m,A.status().state==='synced'?'Up to date.':'')}
        else if(a==='backup'){window.TPStore.downloadBackup()}
        else if(a==='presync'){A.downloadPreSyncBackup()}
        else if(a==='signout'){await A.signOut()}
        else if(a==='clear'){if(confirm('Delete all of your synced data from the cloud? This device keeps its copy.')){await A.clearCloud();msg(m,'Your cloud data was deleted. New changes will sync again while you stay signed in; sign out to stop syncing.')}}
        else if(a==='delete'){if(confirm('Delete your TimePuncher account and all synced data? If you manage a team, its employees and time records are deleted too, and its paid plan is canceled right away with no refund for unused time. This cannot be undone. Data on this device is kept.')){b.disabled=true;msg(m,'Deleting your account…');await A.deleteAccount();tab='signin';render(A.status());msg($('.acct-msg',box)||m,'Your account was deleted.')}}
      }catch(err){b.disabled=false;msg(m,err.message,true)}}});
      return}
    box.innerHTML='<div class="acct-card"><div class="acct-tabs" role="tablist"><button type="button" role="tab" data-tab="signin" aria-selected="'+(tab==='signin')+'">Sign in</button><button type="button" role="tab" data-tab="signup" aria-selected="'+(tab==='signup')+'">Create account</button><button type="button" role="tab" data-tab="forgot" aria-selected="'+(tab==='forgot')+'">Forgot password</button></div>'+
    (tab==='signin'?'<form id="f-auth"><label class="field"><span>Email</span><input type="email" name="email" required autocomplete="email"></label><label class="field"><span>Password</span><input type="password" name="pw" required autocomplete="current-password"></label><div class="actions"><button class="primary" type="submit">Sign in</button><button class="secondary" type="button" data-magic>Email me a sign-in link</button></div><p class="acct-msg" role="status" aria-live="polite"></p></form>':
     tab==='signup'?'<form id="f-auth"><label class="field"><span>Email</span><input type="email" name="email" required autocomplete="email"></label><label class="field"><span>Password (8+ characters)</span><input type="password" name="pw" minlength="8" required autocomplete="new-password"></label><div class="actions"><button class="primary" type="submit">Create free account</button></div><p class="form-note">We will email you a link to confirm your address. Your data on this device is kept and merged into your account.</p><p class="acct-msg" role="status" aria-live="polite"></p></form>':
     '<form id="f-auth"><label class="field"><span>Email</span><input type="email" name="email" required autocomplete="email"></label><div class="actions"><button class="primary" type="submit">Send reset link</button></div><p class="acct-msg" role="status" aria-live="polite"></p></form>')+'</div>';
    box.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){tab=b.getAttribute('data-tab');render(A.status())}});
    var f=$('#f-auth'),m2=$('.acct-msg',f);
    f.onsubmit=async function(e){e.preventDefault();var email=f.email.value.trim();busy(f,true);msg(m2,'Working…');try{
      if(tab==='signin'){await A.signIn(email,f.pw.value);return}
      if(tab==='signup'){var r=await A.signUp(email,f.pw.value);if(r.needsConfirm){busy(f,false);f.reset();msg(m2,'Almost done. Check '+email+' for a confirmation link, then come back here and sign in.')}return}
      await A.resetPassword(email);busy(f,false);msg(m2,'If an account exists for '+email+', a reset link is on its way.');
    }catch(err){busy(f,false);msg(m2,err.message,true)}};
    var mg=$('[data-magic]',f);if(mg)mg.onclick=async function(){var email=f.email.value.trim();if(!email||!f.email.checkValidity()){f.email.reportValidity();return}busy(f,true);try{await A.magicLink(email);msg(m2,'Check '+email+' for a sign-in link.')}catch(err){msg(m2,err.message,true)}busy(f,false)};
  }
  var lastKey='';A.onChange(function(st){var key=(st.user&&st.user.id)+'|'+!!st.recovery+'|'+A.backupAvailable();
    if(key===lastKey&&st.user){var l=$('[data-sync-label]',box),t=$('[data-sync-last]',box);if(l){l.textContent={synced:'Synced',syncing:'Syncing…',offline:'Offline. Changes are saved on this device and will sync when you reconnect.',error:'Sync problem: '+(st.error||'unknown')}[st.state]||st.state}if(t)t.textContent=when(st.last);return}
    lastKey=key;render(st)});
}
if(window.TPAuth)start();else document.addEventListener('tpauth:ready',start);
window.addEventListener('load',function(){if(!window.TPAuth)setTimeout(function(){if(!window.TPAuth)start()},4000)});
})();
