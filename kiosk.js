/* TimePuncher Team PIN kiosk (shared tablet). No login; uses the public key + kiosk token RPCs only. */
(function(){'use strict';
var SB_URL='https://tycxtjvdlsrtqtqzthyh.supabase.co',SB_KEY='sb_publishable_C6tJ-V-FWeuD9G31GjVbKQ_cz_bxjCg';
var app=document.getElementById('kiosk-app'),forget=document.getElementById('kiosk-forget');
var STORE='tp-kiosk-token';
var demo=/^(localhost|127\.0\.0\.1)$/.test(location.hostname)&&new URLSearchParams(location.search).get('demo')==='1';
var client=null,token=null,team=null,selected=null,pin='',busy=false,resetTimer=null,refreshTimer=null,clockTimer=null,err='';

function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function pad(n){return (n<10?'0':'')+n}
function fmtTime(t){return new Date(t).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}
function elapsed(from){var s=Math.max(0,Math.floor((Date.now()-new Date(from).getTime())/1000));return Math.floor(s/3600)+':'+pad(Math.floor(s%3600/60))+':'+pad(s%60)}
function cleanErr(e){var m=(e&&e.message)||String(e||'');var i=m.indexOf(': ');if(/^[A-Z_]+: /.test(m)&&i>0)m=m.slice(i+2);if(/Failed to fetch|NetworkError/i.test(m))return 'No connection. Check the internet and try again.';return m.charAt(0).toUpperCase()+m.slice(1)}
function extractToken(v){v=String(v||'').trim();var m=v.match(/[?&]t=([0-9a-f]{32})/i);if(m)return m[1].toLowerCase();return /^[0-9a-f]{32}$/i.test(v)?v.toLowerCase():null}
function saved(){try{return localStorage.getItem(STORE)}catch(e){return null}}
function save(t){try{if(t)localStorage.setItem(STORE,t);else localStorage.removeItem(STORE)}catch(e){}}

function demoTeam(){
  var now=Date.now();
  return {team_name:'Riverside Cafe',employees:[
    {id:'e1',display_name:'Maya Chen',status:'in',clock_in:new Date(now-3.2*3600000).toISOString()},
    {id:'e2',display_name:'Jordan Lee',status:'out',clock_in:null},
    {id:'e3',display_name:'Sam Ortiz',status:'break',clock_in:new Date(now-5.1*3600000).toISOString()},
    {id:'e4',display_name:'Priya Shah',status:'in',clock_in:new Date(now-1.4*3600000).toISOString()},
    {id:'e5',display_name:'Chris Walker',status:'out',clock_in:null}]};
}

function header(){
  var d=new Date();
  return '<div class="kiosk-head"><div><span class="pill">Team PIN kiosk</span><h1>'+esc(team?team.team_name:'TimePuncher kiosk')+'</h1></div>'+
    '<div class="kiosk-clock"><div class="kiosk-time" data-kiosk-time>'+esc(d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}))+'</div><div class="form-note" data-kiosk-date>'+esc(d.toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric'}))+'</div></div></div>';
}
function badge(st){return '<span class="team-badge st-'+st+'">'+(st==='in'?'Clocked in':st==='break'?'On break':'Clocked out')+'</span>'}

function renderSetup(message){
  if(forget)forget.hidden=true;
  app.innerHTML=header()+'<div class="acct-card kiosk-setup"><h2>Set up this kiosk</h2><p>Paste the kiosk link or token from your team dashboard (Team roster &amp; setup → Kiosk link). It is saved on this device only.</p>'+
    '<form id="kiosk-setup-form"><label class="field"><span>Kiosk link or token</span><input name="tok" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://time-puncher.com/team/kiosk/?t=…" required></label>'+
    '<div class="actions"><button class="primary" type="submit">Open kiosk</button></div><p class="acct-msg error" role="status">'+esc(message||'')+'</p></form></div>';
  document.getElementById('kiosk-setup-form').onsubmit=function(e){e.preventDefault();var t=extractToken(e.target.tok.value);if(!t){renderSetup('That does not look like a kiosk link. Copy the full link from the team dashboard.');return}token=t;save(t);load()};
}
function renderList(){
  if(forget)forget.hidden=false;
  var emps=team.employees||[];
  app.innerHTML=header()+'<p class="kiosk-hint">Tap your name to clock in, take a break, or clock out.</p>'+
    (emps.length?'<div class="kiosk-grid">'+emps.map(function(e){return '<button type="button" class="kiosk-emp st-'+e.status+'" data-emp="'+esc(e.id)+'"><span class="kiosk-emp-name">'+esc(e.display_name)+'</span>'+badge(e.status)+
      (e.clock_in?'<span class="form-note">Since '+esc(fmtTime(e.clock_in))+' · <span data-elapsed="'+esc(e.clock_in)+'">'+elapsed(e.clock_in)+'</span></span>':'')+'</button>'}).join('')+'</div>':'<p class="team-empty">No active employees yet. The manager can add employees on the team dashboard.</p>');
}
function renderPin(){
  var st=selected.status;
  var dots=[0,1,2,3].map(function(i){return '<span class="kiosk-dot'+(i<pin.length?' on':'')+'"></span>'}).join('');
  var keys=['1','2','3','4','5','6','7','8','9','clear','0','back'].map(function(k){
    if(k==='clear')return '<button type="button" class="kiosk-key alt" data-key="clear">Clear</button>';
    if(k==='back')return '<button type="button" class="kiosk-key alt" data-key="back" aria-label="Delete">⌫</button>';
    return '<button type="button" class="kiosk-key" data-key="'+k+'">'+k+'</button>'}).join('');
  var acts=st==='out'?'<button type="button" class="primary kiosk-act" data-punch="clock_in">Clock In</button>':
    st==='in'?'<button type="button" class="secondary kiosk-act" data-punch="start_break">Start Break</button><button type="button" class="primary kiosk-act" data-punch="clock_out">Clock Out</button>':
    '<button type="button" class="primary kiosk-act" data-punch="end_break">End Break</button><button type="button" class="secondary kiosk-act" data-punch="clock_out">Clock Out</button>';
  app.innerHTML=header()+'<div class="kiosk-pin-wrap"><div class="kiosk-pin-head"><button type="button" class="secondary small" data-back-list>← Back</button><div><h2>'+esc(selected.display_name)+'</h2>'+badge(st)+'</div></div>'+
    '<p class="kiosk-hint">Enter your PIN, then choose an action.</p><div class="kiosk-dots" aria-label="PIN digits entered: '+pin.length+'">'+dots+'</div>'+
    '<div class="kiosk-keys">'+keys+'</div><div class="kiosk-acts">'+acts+'</div><p class="acct-msg error kiosk-err" role="status">'+esc(err)+'</p></div>';
}
function renderConfirm(res,action){
  var label={clock_in:'Clocked in',start_break:'Break started',end_break:'Break ended',clock_out:'Clocked out'}[action]||'Done';
  app.innerHTML=header()+'<div class="kiosk-confirm st-'+esc(res.status||'')+'" role="status"><div class="kiosk-check" aria-hidden="true">✓</div><h2>'+esc(res.display_name||'')+'</h2><p class="kiosk-confirm-text">'+esc(label)+' at '+esc(fmtTime(res.at||Date.now()))+'</p><p class="form-note">Ready for the next person…</p></div>';
  clearTimeout(resetTimer);
  resetTimer=setTimeout(function(){selected=null;pin='';err='';load()},4000);
}

async function load(){
  if(demo){team=demoTeam();selected?renderPin():renderList();return}
  if(!client){renderSetup('The kiosk could not load. Check the connection and reload.');return}
  try{
    var r=await client.rpc('kiosk_get_team',{p_kiosk_token:token});
    if(r.error){if(/KIOSK_NOT_FOUND/.test(r.error.message)){save(null);token=null;team=null;renderSetup('This kiosk link is not valid or was rotated. Ask the manager for the new link.');return}throw r.error}
    team=r.data;
    if(selected){var s=(team.employees||[]).filter(function(e){return e.id===selected.id})[0];if(s)selected=s;else{selected=null;pin=''}}
    if(document.querySelector('.kiosk-confirm'))return;
    selected?renderPin():renderList();
  }catch(e){if(!team){app.innerHTML=header()+'<p class="notice">'+esc(cleanErr(e))+'</p>'}
  }
}
async function punch(action){
  if(busy)return;
  if(pin.length<4){err='Enter your 4-digit PIN.';renderPin();return}
  busy=true;err='';
  try{
    var res;
    if(demo){res={ok:pin!=='0000',status:{clock_in:'in',start_break:'break',end_break:'in',clock_out:'out'}[action],display_name:selected.display_name,at:new Date().toISOString(),message:'Wrong PIN. Try again.'}}
    else{var r=await client.rpc('kiosk_punch',{p_kiosk_token:token,p_employee_id:selected.id,p_pin:pin,p_action:action});if(r.error)throw r.error;res=r.data}
    if(!res||res.ok===false){pin='';err=(res&&res.message)||'Wrong PIN. Try again.';renderPin();return}
    renderConfirm(res,action);
  }catch(e){pin='';err=cleanErr(e);renderPin()}
  finally{busy=false}
}

app.addEventListener('click',function(ev){
  var b=ev.target.closest('button');if(!b)return;
  var emp=b.getAttribute('data-emp');
  if(emp){selected=(team.employees||[]).filter(function(e){return e.id===emp})[0];pin='';err='';if(selected)renderPin();return}
  var k=b.getAttribute('data-key');
  if(k){err='';if(k==='clear')pin='';else if(k==='back')pin=pin.slice(0,-1);else if(pin.length<6)pin+=k;
    var n=pin.length;renderPin();var d=app.querySelector('.kiosk-dots');if(d)d.setAttribute('data-n',n);return}
  if(b.hasAttribute('data-back-list')){selected=null;pin='';err='';renderList();return}
  var p=b.getAttribute('data-punch');if(p)punch(p);
});
document.addEventListener('keydown',function(ev){
  if(!selected||document.querySelector('.kiosk-confirm'))return;
  if(/^[0-9]$/.test(ev.key)){if(pin.length<6)pin+=ev.key;err='';renderPin()}
  else if(ev.key==='Backspace'){pin=pin.slice(0,-1);renderPin()}
  else if(ev.key==='Escape'){selected=null;pin='';renderList()}
});
if(forget)forget.onclick=function(){if(confirm('Remove this kiosk link from this device?')){save(null);token=null;team=null;selected=null;renderSetup()}};

clockTimer=setInterval(function(){var d=new Date();var t=document.querySelector('[data-kiosk-time]');if(t)t.textContent=d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});
  document.querySelectorAll('[data-elapsed]').forEach(function(el){el.textContent=elapsed(el.getAttribute('data-elapsed'))})},1000);
refreshTimer=setInterval(function(){if(!selected&&!document.querySelector('.kiosk-confirm')&&token&&document.visibilityState==='visible')load()},30000);

(function init(){
  var q=new URLSearchParams(location.search).get('t');
  var qt=extractToken(q);
  if(qt){token=qt;if(!demo)save(qt);try{history.replaceState(null,'',location.pathname)}catch(e){}}
  else token=extractToken(saved());
  if(demo){load();return}
  if(window.supabase)client=window.supabase.createClient(SB_URL,SB_KEY,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
  if(!token){renderSetup();return}
  load();
})();
})();
