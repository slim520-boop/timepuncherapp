/* TimePuncher optional accounts + cloud sync (Supabase).
   Loaded lazily: only on /account/, when a saved session exists, or when an email link lands on a page.
   Uses the public publishable key; every row is protected by row level security (users only see their own rows). */
(function(){'use strict';
if(window.TPAuth)return;
var SB_URL='https://tycxtjvdlsrtqtqzthyh.supabase.co',SB_KEY='sb_publishable_C6tJ-V-FWeuD9G31GjVbKQ_cz_bxjCg';
var S=window.TPStore,root=(document.body&&document.body.dataset.root)||'/';
if(!window.supabase||!S){console.warn('TimePuncher sync unavailable');return}
var client=window.supabase.createClient(SB_URL,SB_KEY,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true,flowType:'implicit'}});
var user=null,pending={},timer=null,busy=false,again=false,listeners=[],status={state:'signed-out',last:null,error:null,keys:0,applied:0};
var ACCOUNT_URL=location.origin+'/account/';
function syncable(k){return typeof k==='string'&&k&&k.charAt(0)!=='_'&&k.indexOf('ui.')!==0}
function stKey(){return 'tpsync:'+(user?user.id:'')}
function loadSt(){try{return JSON.parse(localStorage.getItem(stKey())||'{}')||{}}catch(e){return {}}}
function saveSt(st){try{localStorage.setItem(stKey(),JSON.stringify(st))}catch(e){}}
function ms(t){var n=t?Date.parse(t):NaN;return isNaN(n)?0:n}
function localTime(k){var t=S.keyTime(k);if(t)return t;var m=S.meta();return S.has(k)?(m.updatedAt||'1970-01-01T00:00:00.000Z'):null}
function emit(){status.user=user?{id:user.id,email:user.email}:null;listeners.slice().forEach(function(fn){try{fn(status)}catch(e){}});updateSlot()}
function setStatus(o){for(var k in o)status[k]=o[k];emit()}
function updateSlot(){document.querySelectorAll('[data-auth-slot]').forEach(function(a){a.hidden=false;a.textContent=user?'Account':'Sign in';a.title=user?('Signed in as '+(user.email||'')+(status.state==='offline'?' (offline, will sync later)':'')):'Optional: sign in to sync your data across devices'})}
function sameJSON(a,b){try{return JSON.stringify(a)===JSON.stringify(b)}catch(e){return false}}
function idArray(v){return Array.isArray(v)&&v.every(function(r){return r&&typeof r==='object'&&typeof r.id==='string'})}
function unionById(a,b){var out={},order=[];a.concat(b).forEach(function(r){var cur=out[r.id];if(!cur){out[r.id]=r;order.push(r.id)}else{var ta=ms(cur.updatedAt||cur.createdAt),tb=ms(r.updatedAt||r.createdAt);if(tb>ta)out[r.id]=r}});return order.map(function(id){return out[id]})}
function row(k){var v=S.get(k);var t=localTime(k)||new Date().toISOString();return {user_id:user.id,key:k,value:S.has(k)?v:null,deleted:!S.has(k),updated_at:t}}
function backupBeforeFirstSync(){try{if(!localStorage.getItem('tpsync:backup')&&S.keys().some(syncable))localStorage.setItem('tpsync:backup',JSON.stringify(S.exportAll()))}catch(e){}}
async function upsert(rows){if(!rows.length)return;for(var i=0;i<rows.length;i+=200){var r=await client.from('user_data').upsert(rows.slice(i,i+200),{onConflict:'user_id,key'});if(r.error)throw r.error}}
/* Full two-way merge: newest edit time wins per key. On a device's first sync, lists of records are combined instead, so nothing local is lost. */
async function reconcile(){
  if(!user)return;if(busy){again=true;return}busy=true;
  try{
    if(!navigator.onLine){setStatus({state:'offline'});return}
    setStatus({state:'syncing',error:null});
    var res=await client.from('user_data').select('key,value,deleted,updated_at').limit(5000);
    if(res.error)throw res.error;
    var st=loadSt(),first=!st.last,cloud={};
    if(first)backupBeforeFirstSync();
    (res.data||[]).forEach(function(r){cloud[r.key]=r});
    var m=S.meta(),known={};S.keys().forEach(function(k){known[k]=1});Object.keys((m&&m.k)||{}).forEach(function(k){known[k]=1});Object.keys(cloud).forEach(function(k){known[k]=1});
    var push=[],applied=0;
    Object.keys(known).filter(syncable).forEach(function(k){
      var c=cloud[k],lHas=S.has(k),lt=localTime(k);
      if(!c){if(lHas||(lt&&st.synced&&st.synced[k]))push.push(row(k));return}
      var ct=ms(c.updated_at);
      if(!lHas&&!lt){if(!c.deleted){S.applyRemote(k,c.value,c.updated_at);applied++}return}
      var lv=lHas?S.get(k):null;
      if(first&&lHas&&!c.deleted&&!sameJSON(lv,c.value)&&idArray(lv)&&idArray(c.value)){S.set.call(null,k,unionById(c.value,lv));push.push(row(k));applied++;return}
      if(ct>ms(lt)){if(c.deleted){if(lHas){S.applyRemote(k,null,c.updated_at);applied++}}else if(!sameJSON(lv,c.value)||!lHas){S.applyRemote(k,c.value,c.updated_at);applied++}else S.applyRemote(k,c.value,c.updated_at)}
      else if(ms(lt)>ct){push.push(row(k))}
    });
    var seen={};push=push.filter(function(r){if(seen[r.key])return false;seen[r.key]=1;return true});
    await upsert(push);
    push.forEach(function(r){delete pending[r.key]});
    st.last=new Date().toISOString();st.synced={};S.keys().filter(syncable).forEach(function(k){st.synced[k]=1});saveSt(st);
    setStatus({state:'synced',last:st.last,keys:S.keys().filter(syncable).length,applied:applied});
    if(applied)remoteNotice(applied);
  }catch(e){setStatus({state:navigator.onLine?'error':'offline',error:(e&&e.message)||String(e)})}
  finally{busy=false;if(again){again=false;setTimeout(reconcile,300)}}
}
async function flush(){
  timer=null;if(!user)return;var ks=Object.keys(pending);if(!ks.length)return;
  if(!navigator.onLine){setStatus({state:'offline'});return}
  try{await upsert(ks.map(row));ks.forEach(function(k){delete pending[k]});var st=loadSt();st.synced=st.synced||{};ks.forEach(function(k){st.synced[k]=1});st.last=new Date().toISOString();saveSt(st);setStatus({state:'synced',last:st.last,error:null})}
  catch(e){setStatus({state:navigator.onLine?'error':'offline',error:(e&&e.message)||String(e)});timer=setTimeout(flush,15000)}
}
S.setRemote({push:function(k){if(!user||!syncable(k))return;pending[k]=1;clearTimeout(timer);timer=setTimeout(flush,1500)}});
var SELF_RENDER={'punch-clock':1,'project-timer':1};
function remoteNotice(n){var tool=document.querySelector('[data-protool]');if(!tool||SELF_RENDER[tool.getAttribute('data-protool')]||document.querySelector('.sync-notice'))return;var d=document.createElement('div');d.className='sync-notice';d.setAttribute('role','status');d.innerHTML='<p>Synced newer data from your account.</p><button type="button" class="primary">Reload</button><button type="button" class="x" aria-label="Dismiss">×</button>';d.querySelector('.primary').onclick=function(){location.reload()};d.querySelector('.x').onclick=function(){d.remove()};document.body.appendChild(d)}
async function setUser(u){var was=user&&user.id;user=u||null;if(!user){setStatus({state:'signed-out',last:null,error:null});return}if(was!==user.id){setStatus({state:'syncing'});await reconcile()}else emit()}
client.auth.onAuthStateChange(function(ev,session){
  if(ev==='PASSWORD_RECOVERY'){status.recovery=true}
  setTimeout(function(){setUser(session&&session.user)},0);
  if(session&&/access_token|type=/.test(location.hash)){try{history.replaceState(null,'',location.pathname+location.search)}catch(e){}}
});
window.addEventListener('online',function(){reconcile()});
window.addEventListener('offline',function(){if(user)setStatus({state:'offline'})});
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible'&&user)reconcile()});
setInterval(function(){if(user&&document.visibilityState==='visible')reconcile()},120000);
window.addEventListener('pagehide',function(){if(user&&Object.keys(pending).length)flush()});
function errMsg(e){var m=(e&&e.message)||String(e);if(/Invalid login credentials/i.test(m))return 'That email and password do not match an account.';if(/Email not confirmed/i.test(m))return 'Please confirm your email first. Check your inbox for the link.';if(/rate limit|too many/i.test(m))return 'Too many emails were sent recently. Please wait a while and try again.';if(/Failed to fetch|NetworkError/i.test(m))return 'You appear to be offline. Try again when you are connected.';return m}
window.TPAuth={
  client:client,
  status:function(){return status},
  onChange:function(fn){listeners.push(fn);try{fn(status)}catch(e){}return function(){listeners=listeners.filter(function(f){return f!==fn})}},
  signUp:async function(email,password){var r=await client.auth.signUp({email:email,password:password,options:{emailRedirectTo:ACCOUNT_URL}});if(r.error)throw new Error(errMsg(r.error));var u=r.data&&r.data.user;if(u&&Array.isArray(u.identities)&&u.identities.length===0)throw new Error('An account with that email already exists. Sign in or reset your password.');try{window.rampify&&window.rampify.trackConversion&&window.rampify.trackConversion({label:'signup'})}catch(e){}return {needsConfirm:!r.data.session}},
  signIn:async function(email,password){var r=await client.auth.signInWithPassword({email:email,password:password});if(r.error)throw new Error(errMsg(r.error));return r.data},
  magicLink:async function(email){var r=await client.auth.signInWithOtp({email:email,options:{emailRedirectTo:ACCOUNT_URL,shouldCreateUser:false}});if(r.error)throw new Error(errMsg(r.error))},
  resetPassword:async function(email){var r=await client.auth.resetPasswordForEmail(email,{redirectTo:ACCOUNT_URL});if(r.error)throw new Error(errMsg(r.error))},
  updatePassword:async function(pw){var r=await client.auth.updateUser({password:pw});if(r.error)throw new Error(errMsg(r.error));status.recovery=false;emit()},
  signOut:async function(){if(Object.keys(pending).length){try{await flush()}catch(e){}}var r=await client.auth.signOut({scope:'local'});if(r.error)throw new Error(errMsg(r.error));user=null;setStatus({state:'signed-out'})},
  syncNow:function(){return reconcile()},
  clearCloud:async function(){if(!user)return;var r=await client.from('user_data').delete().eq('user_id',user.id);if(r.error)throw new Error(errMsg(r.error));var st=loadSt();st.last=null;st.synced={};saveSt(st);try{localStorage.removeItem('tpsync:backup')}catch(e){}setStatus({state:'synced',keys:0})},
  deleteAccount:async function(){if(!user)return;var g=await client.auth.getSession(),tok=g.data&&g.data.session&&g.data.session.access_token;if(!tok)throw new Error('Please sign in again, then delete your account.');var r,d=null;try{r=await fetch('/api/account/delete',{method:'POST',headers:{authorization:'Bearer '+tok}})}catch(e){throw new Error(errMsg(e))}try{d=await r.json()}catch(e){}if(!r.ok||!d||!d.ok)throw new Error((d&&d.error)||'Your account could not be deleted. Try again later.');try{localStorage.removeItem(stKey())}catch(e){}await client.auth.signOut({scope:'local'}).catch(function(){});user=null;setStatus({state:'signed-out'})},
  backupAvailable:function(){try{return !!localStorage.getItem('tpsync:backup')}catch(e){return false}},
  downloadPreSyncBackup:function(){var raw=localStorage.getItem('tpsync:backup');if(!raw)return;var a=document.createElement('a');a.href=URL.createObjectURL(new Blob([raw],{type:'application/json'}));a.download='timepuncher-before-first-sync.json';document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},500)}
};
client.auth.getSession().then(function(r){setUser(r.data&&r.data.session&&r.data.session.user)});
updateSlot();
document.dispatchEvent(new CustomEvent('tpauth:ready'));
})();
