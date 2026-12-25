/* TimePuncher Team Time Clock: manager dashboard + employee self-service. Vanilla JS, uses TPAuth's Supabase client. */
(function(){'use strict';
var app=document.getElementById('team-app');
if(!app)return;
var EMP_COLS='id,team_id,user_id,display_name,hourly_rate,pin_set,active,created_at';
var SHIFT_COLS='id,team_id,employee_id,clock_in,clock_out,break_started_at,break_minutes,approved,note,source,created_at';
var TEAM_COLS='id,owner_id,name,plan,max_employees,overtime_threshold_hours,overtime_multiplier,kiosk_token,invite_code,created_at,stripe_customer_id,stripe_subscription_id,subscription_status,current_period_end,gps_enabled,work_lat,work_lng,work_radius_m';
var IMG_COLS='id,shift_id,uploaded_by,path,created_at,expires_at',IMG_MAX=5,IMG_BUCKET='shift-proof';
var KIOSK_BASE='https://time-puncher.com/team/kiosk/?t=';
var A=null,C=null,user=null;
var S={team:null,employees:[],shifts:[],open:[],memberships:[],pinSecurity:null,images:[],imagesReady:false,history:[],historyAt:0,historyFrom:null,historyError:false,schedWeek:null,sched:null,nowSched:[],requests:[],locs:[],payItems:null,openRun:null,gpsOpen:false,my:null,myPay:[],range:'week',from:null,to:null,editShift:null,adding:false,view:null,msg:'',msgBad:false,signedTab:'signin',authMsg:'',authBad:false,showJoin:false};
var tick=null,refreshTimer=null;
var demo=/^(localhost|127\.0\.0\.1)$/.test(location.hostname)?new URLSearchParams(location.search).get('demo'):null;
var PLAN_NOTE='Free up to 5 active employees · Team Pro $4.99/mo up to 25 · Team Unlimited AI $9.99/mo with no employee limit and an AI assistant';
var billingNotice=null;
(function(){try{var u=new URL(location.href),b=u.searchParams.get('billing');if(b==='success'||b==='cancel'){billingNotice=b;u.searchParams.delete('billing');history.replaceState(null,'',u.pathname+(u.searchParams.toString()?'?'+u.searchParams.toString():'')+u.hash)}}catch(e){}})();

function $(s,el){return (el||document).querySelector(s)}
function $$(s,el){return Array.prototype.slice.call((el||document).querySelectorAll(s))}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function pad(n){return (n<10?'0':'')+n}
function num(v){var n=parseFloat(v);return isNaN(n)?0:n}
function money(n){n=Math.round(n*100)/100;return (n<0?'-':'')+'$'+Math.abs(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}
function hrs(n){return (Math.round(n*100)/100).toFixed(2)}
function ymd(d){return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())}
function parseYmd(s){var p=String(s||'').split('-').map(Number);return p.length===3&&p[0]?new Date(p[0],p[1]-1,p[2]):null}
function fmtTime(t){return t?new Date(t).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}):'—'}
function fmtDate(t){return new Date(t).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'})}
function fmtDateTime(t){return t?new Date(t).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'—'}
function toLocalInput(t){if(!t)return '';var d=new Date(t);return ymd(d)+'T'+pad(d.getHours())+':'+pad(d.getMinutes())}
function fromLocalInput(v){if(!v)return null;var d=new Date(v);return isNaN(d)?null:d.toISOString()}
function elapsed(from,minusMs){var s=Math.max(0,Math.floor((Date.now()-new Date(from).getTime()-(minusMs||0))/1000));return Math.floor(s/3600)+':'+pad(Math.floor(s%3600/60))+':'+pad(s%60)}
function errText(e){var m=(e&&e.message)||String(e||'Something went wrong');
  if(/PRO_PLAN_EMPLOYEE_LIMIT/.test(m))return 'Team Pro supports up to 25 active employees. Upgrade to Team Unlimited AI ($9.99/mo) for unlimited employees.';
  if(/FREE_PLAN_EMPLOYEE_LIMIT/.test(m))return 'Free teams are limited to 5 active employees. Upgrade to add more: Team Pro is $4.99/mo for up to 25 employees, or Team Unlimited AI is $9.99/mo for unlimited employees. Use the Upgrade button at the top of your dashboard.';
  var i=m.indexOf(': ');if(/^[A-Z_]+: /.test(m)&&i>0)m=m.slice(i+2);
  if(/Failed to fetch|NetworkError/i.test(m))return 'You appear to be offline. Try again when you are connected.';
  return m.charAt(0).toUpperCase()+m.slice(1)}
function startOfWeek(d){var x=new Date(d.getFullYear(),d.getMonth(),d.getDate());var dow=(x.getDay()+6)%7;x.setDate(x.getDate()-dow);return x}
function addDays(d,n){var x=new Date(d);x.setDate(x.getDate()+n);return x}
function setRange(kind){
  var today=new Date(),mon=startOfWeek(today);
  S.range=kind;
  if(kind==='week'){S.from=mon;S.to=addDays(mon,6)}
  else if(kind==='last'){S.from=addDays(mon,-7);S.to=addDays(mon,-1)}
  else if(kind==='biweekly'){S.from=addDays(mon,-7);S.to=addDays(mon,6)}
}
function rangeBounds(){var f=S.from,t=addDays(S.to,1);return {start:f.toISOString(),end:t.toISOString()}}
function weekKey(t){return ymd(startOfWeek(new Date(t)))}

/* ---------- pay math (gross only, weekly overtime) ---------- */
function shiftHours(s,nowMs){
  var out=s.clock_out?new Date(s.clock_out).getTime():(nowMs||null);
  if(out==null)return 0;
  var br=(s.break_minutes||0)*60000;
  if(!s.clock_out&&s.break_started_at)br+=Math.max(0,(nowMs||Date.now())-new Date(s.break_started_at).getTime());
  return Math.max(0,(out-new Date(s.clock_in).getTime()-br)/3600000);
}
function payroll(team,employees,shifts){
  var thr=num(team.overtime_threshold_hours)||40,mult=num(team.overtime_multiplier)||1.5;
  var byEmp={};
  shifts.forEach(function(s){if(!s.clock_out)return;(byEmp[s.employee_id]=byEmp[s.employee_id]||[]).push(s)});
  var rows=employees.filter(function(e){return byEmp[e.id]||e.active}).map(function(e){
    var weeks={},total=0,reg=0,ot=0;
    (byEmp[e.id]||[]).forEach(function(s){var k=weekKey(s.clock_in);weeks[k]=(weeks[k]||0)+shiftHours(s)});
    Object.keys(weeks).forEach(function(k){var h=weeks[k];total+=h;reg+=Math.min(h,thr);ot+=Math.max(0,h-thr)});
    var rate=num(e.hourly_rate);
    return {emp:e,shifts:(byEmp[e.id]||[]).length,total:total,reg:reg,ot:ot,rate:rate,gross:reg*rate+ot*rate*mult};
  });
  var sum={total:0,reg:0,ot:0,gross:0};rows.forEach(function(r){sum.total+=r.total;sum.reg+=r.reg;sum.ot+=r.ot;sum.gross+=r.gross});
  return {rows:rows,sum:sum,thr:thr,mult:mult};
}

/* ---------- demo data (local preview only) ---------- */
function demoData(kind){
  var now=new Date(),mon=startOfWeek(now);
  var team={id:'demo-team',owner_id:'demo',name:'Riverside Cafe',plan:'free',max_employees:5,overtime_threshold_hours:40,overtime_multiplier:1.5,kiosk_token:'0123456789abcdef0123456789abcdef',invite_code:'7K2P9QXA',created_at:now.toISOString()};
  var names=[['Maya Chen',18],['Jordan Lee',17.5],['Sam Ortiz',19],['Priya Shah',16.5],['Chris Walker',20]];
  var emps=names.map(function(n,i){return {id:'e'+(i+1),team_id:'demo-team',user_id:i===0?'demo-emp':null,display_name:n[0],hourly_rate:n[1],pin_set:true,active:true,created_at:now.toISOString()}});
  var shifts=[],id=1;
  function at(day,h,m){var d=addDays(mon,day);d.setHours(h,m||0,0,0);return d}
  for(var d=0;d<7;d++){
    var day=addDays(mon,d);if(day>now)break;
    emps.forEach(function(e,i){
      if((d+i)%3===2&&d!==0)return;
      var cin=at(d,7+i%3,i*5),cout=new Date(cin.getTime()+((i===2&&d>=4?10.5:8)+ (i%2?0.5:0))*3600000);
      if(cout>now)return;
      shifts.push({id:'s'+(id++),team_id:'demo-team',employee_id:e.id,clock_in:cin.toISOString(),clock_out:cout.toISOString(),break_started_at:null,break_minutes:30,approved:d<Math.max(0,(now.getDay()+6)%7-1),note:null,source:i%2?'kiosk':'web',created_at:cin.toISOString()});
    });
  }
  var open=[];
  if(now.getHours()>=1){
    open.push({id:'o1',team_id:'demo-team',employee_id:'e1',clock_in:new Date(now.getTime()-3.2*3600000).toISOString(),clock_out:null,break_started_at:null,break_minutes:0,approved:false,note:null,source:'kiosk'});
    open.push({id:'o2',team_id:'demo-team',employee_id:'e3',clock_in:new Date(now.getTime()-5.1*3600000).toISOString(),clock_out:null,break_started_at:new Date(now.getTime()-12*60000).toISOString(),break_minutes:0,approved:false,note:null,source:'web'});
    if(ymd(now)===ymd(startOfWeek(now))||true){shifts=shifts.filter(function(s){return !(s.employee_id==='e1'||s.employee_id==='e3')||ymd(new Date(s.clock_in))!==ymd(now)})}
  }
  var pinSecurity={team_locked:false,team_locked_until:null,team_requires_manager_unlock:false,team_lockouts_today:0,locked_employees:[{employee_id:'e5',display_name:'Chris Walker',locked_until:new Date(now.getTime()+12*60000).toISOString(),requires_manager_unlock:false,lockouts_today:1}],recent_attempts:[{id:3,employee_id:'e5',employee_name:'Chris Walker',source:'kiosk',reason:'wrong_pin',created_at:new Date(now.getTime()-3*60000).toISOString()},{id:2,employee_id:'e5',employee_name:'Chris Walker',source:'kiosk',reason:'wrong_pin',created_at:new Date(now.getTime()-4*60000).toISOString()},{id:1,employee_id:'e2',employee_name:'Jordan Lee',source:'invite',reason:'wrong_pin',created_at:new Date(now.getTime()-22*60000).toISOString()}]};
  var history=[];
  for(var w=1;w<=4;w++)for(var wd=0;wd<5;wd++)emps.forEach(function(e,i){
    if((wd+i)%5===4||(w===1&&wd===3&&i===3))return;
    var hin=at(wd-7*w,7+i%3,i*5),len=w===1&&wd===2&&i===4?17.4:w===1&&wd===1&&i===1?0.05:8.5+(i===2?1.5:0);
    history.push({id:'h'+w+wd+i,team_id:'demo-team',employee_id:e.id,clock_in:hin.toISOString(),clock_out:new Date(hin.getTime()+len*3600000).toISOString(),break_started_at:null,break_minutes:len>1?30:0,approved:w>1,note:null,source:'kiosk',created_at:hin.toISOString()});
  });
  return {history:history,team:team,employees:emps,shifts:shifts.concat(open),open:open,pinSecurity:pinSecurity,kind:kind};
}

/* ---------- data ---------- */
async function loadManager(){
  var t=await C.from('teams').select(TEAM_COLS).order('created_at').limit(1);
  if(t.error)throw t.error;
  S.team=t.data&&t.data[0]||null;
  if(!S.team){S.employees=[];S.shifts=[];S.open=[];S.nowSched=[];S.requests=[];S.pinSecurity=null;S.images=[];return}
  var b=rangeBounds();
  var rs=await Promise.all([
    C.from('team_employees').select(EMP_COLS).eq('team_id',S.team.id).order('display_name'),
    C.from('team_shifts').select(SHIFT_COLS).eq('team_id',S.team.id).gte('clock_in',b.start).lt('clock_in',b.end).order('clock_in',{ascending:false}),
    C.from('team_shifts').select(SHIFT_COLS).eq('team_id',S.team.id).is('clock_out',null),
    C.rpc('get_team_pin_security',{p_team_id:S.team.id}),
    allImages(function(){return C.from('team_shift_attachments').select(IMG_COLS+',team_shifts!inner(clock_in)').eq('team_id',S.team.id).gte('team_shifts.clock_in',b.start).lt('team_shifts.clock_in',b.end)})
  ]);
  for(var i=0;i<3;i++){if(rs[i].error)throw rs[i].error}
  S.employees=rs[0].data||[];S.shifts=rs[1].data||[];S.open=rs[2].data||[];
  S.pinSecurity=(rs[3]&&!rs[3].error&&rs[3].data)?rs[3].data:null;
  setImages(rs[4]);
  await Promise.all([loadHistory(),loadOps()]);
}
// The last five weeks, for missed-punch alerts and the assistant. Reloaded after a change, or every 15 minutes.
async function loadHistory(){
  if(S.historyAt&&Date.now()-S.historyAt<900000)return;
  var from=addDays(startOfWeek(new Date()),-28),out=[];
  try{
    for(var i=0;i<10;i++){
      var r=await C.from('team_shifts').select(SHIFT_COLS).eq('team_id',S.team.id).gte('clock_in',from.toISOString()).order('clock_in',{ascending:false}).order('id').range(i*1000,i*1000+999);
      if(r.error)throw r.error;out=out.concat(r.data||[]);if((r.data||[]).length<1000)break;
    }
    S.history=out;S.historyFrom=from;S.historyAt=Date.now();S.historyError=false;
  }catch(e){S.historyError=true}
}
// Images are an extra: if they cannot load, the rest of the dashboard still works.
function setImages(r){S.imagesReady=!!(r&&!r.error);S.images=S.imagesReady&&r.data||[]}
// Expired images are hidden here, because the cleanup that deletes them runs once an hour.
function allImages(make){var now=new Date().toISOString();return allRows(function(){return make().gt('expires_at',now).order('created_at').order('id')}).then(function(d){return {data:d}},function(e){return {error:e}})}
function imagesOf(shiftId){return S.images.filter(function(i){return i.shift_id===shiftId})}
async function loadMemberships(){
  var r=await C.rpc('my_team_memberships');if(r.error)throw r.error;
  S.memberships=r.data||[];
  var m=S.memberships[0];
  if(!m){S.empShifts=[];S.images=[];S.my=null;S.myPay=[];return}
  var rs=await Promise.all([
    C.from('team_shifts').select(SHIFT_COLS).eq('employee_id',m.employee_id).is('clock_out',null).limit(1),
    C.from('team_shifts').select(SHIFT_COLS).eq('employee_id',m.employee_id).order('clock_in',{ascending:false}).limit(30),
    m.active?C.rpc('my_schedule',{p_employee_id:m.employee_id}):{data:null},
    C.from('team_pay_items').select('*').eq('employee_id',m.employee_id).order('period_end',{ascending:false}).limit(26)
  ]);
  rs.slice(0,2).forEach(function(x){if(x.error)throw x.error});
  S.my=rs[2].error?null:rs[2].data;S.myPay=rs[3].error?[]:rs[3].data||[];
  S.empOpen=rs[0].data&&rs[0].data[0]||null;S.empShifts=rs[1].data||[];
  var ids=S.empShifts.map(function(s){return s.id});
  setImages(ids.length?await allImages(function(){return C.from('team_shift_attachments').select(IMG_COLS).in('shift_id',ids)}):{data:[]});
}
async function reload(keepMsg){
  if(demo)return render();
  if(!keepMsg){S.msg='';S.historyAt=0}
  try{
    if(S.view==='employee')await loadMemberships();
    else{
      await loadManager();
      if(!S.team){await loadMemberships();if(S.memberships.length&&!S.forceManagerSetup)S.view='employee'}
    }
  }catch(e){S.msg=errText(e);S.msgBad=true}
  render();
}

/* ---------- rendering ---------- */
function flash(text,bad){S.msg=text||'';S.msgBad=!!bad;var el=$('#team-msg');if(el){el.textContent=S.msg;el.classList.toggle('error',!!bad)}}
function msgHtml(){return '<p class="acct-msg team-msg'+(S.msgBad?' error':'')+'" id="team-msg" role="status" aria-live="polite">'+esc(S.msg)+'</p>'}

function authCard(){
  var tab=S.signedTab;
  var tabs='<div class="acct-tabs" role="tablist"><button type="button" role="tab" data-tab="signin" aria-selected="'+(tab==='signin')+'">Sign in</button><button type="button" role="tab" data-tab="signup" aria-selected="'+(tab==='signup')+'">Create free account</button><button type="button" role="tab" data-tab="invite" aria-selected="'+(tab==='invite')+'">Have a team invite code?</button></div>';
  var body;
  if(tab==='invite'){
    body='<h2>Join your team</h2><p>Employees: sign in or create a free account, then enter your team\'s invite code and your PIN to clock in from your own phone.</p>'+
      '<div class="actions"><button class="primary" type="button" data-tab="signin">Sign in to join</button><button class="secondary" type="button" data-tab="signup">Create free account</button></div>';
  }else{
    var su=tab==='signup';
    body='<h2>'+(su?'Create your free account':'Sign in to Team Time Clock')+'</h2><p>'+(su?'Managers: create a free account to start a team. Employees: create one to link your phone with an invite code.':'Use your TimePuncher account. Managers see the team dashboard; employees see their own clock.')+'</p>'+
      '<form id="team-auth" novalidate><label class="field"><span>Email</span><input type="email" name="email" required autocomplete="email" maxlength="200"></label>'+
      '<label class="field"><span>Password</span><input type="password" name="pw" required minlength="8" autocomplete="'+(su?'new-password':'current-password')+'"></label>'+
      '<div class="actions"><button class="primary" type="submit">'+(su?'Create free account':'Sign in')+'</button></div></form>';
  }
  return '<div class="team-landing"><div class="acct-card team-auth-card">'+tabs+body+'<p class="acct-msg'+(S.authBad?' error':'')+'" role="status" aria-live="polite">'+esc(S.authMsg)+'</p></div>'+
    '<div class="team-feature-grid">'+feature('Shared PIN kiosk','Put the kiosk link on a tablet. Employees tap their name and enter a 4-digit PIN.')+feature('Phone logins','Employees can also link their own TimePuncher login with the invite code and PIN.')+feature('Schedules and shift swaps','Plan the week. Employees see their shifts and ask teammates to cover, and you approve.')+feature('Payroll CSV export','Approve shifts and export regular hours, overtime and estimated gross pay.')+'</div></div>'+
    '<p class="form-note team-plan-note">'+PLAN_NOTE+'</p>';
}
function feature(t,d){return '<div class="team-feature"><h3>'+esc(t)+'</h3><p>'+esc(d)+'</p></div>'}

function joinForm(inline){
  return '<form class="acct-card team-join" id="team-join"><h2>Join a team with an invite code</h2><p>Enter the invite code from your manager and the PIN they gave you.</p><div class="team-form-row">'+
    '<label class="field"><span>Invite code</span><input name="code" maxlength="8" autocapitalize="characters" autocomplete="off" required placeholder="8 characters"></label>'+
    '<label class="field"><span>Your PIN</span><input name="pin" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" required></label></div>'+
    '<div class="actions"><button class="primary" type="submit">Join team</button>'+(inline?'<button class="secondary" type="button" data-act="hide-join">Cancel</button>':'')+'</div><p class="acct-msg" data-join-msg role="status"></p></form>';
}

function setupView(){
  return '<div class="team-setup-grid"><form class="acct-card" id="team-create"><h2>Create your team</h2><p>Set up a free team for up to 5 active employees.</p>'+
    '<label class="field"><span>Team name</span><input name="name" maxlength="80" required placeholder="e.g. Riverside Cafe"></label>'+
    '<div class="team-form-row"><label class="field"><span>Weekly overtime after (hours)</span><input name="thr" type="number" min="1" max="168" step="0.5" value="40"></label>'+
    '<label class="field"><span>Overtime multiplier</span><input name="mult" type="number" min="1" max="5" step="0.1" value="1.5"></label></div>'+
    '<div class="actions"><button class="primary" type="submit">Create team</button></div><p class="acct-msg" data-create-msg role="status"></p>'+
    '<p class="form-note">'+PLAN_NOTE+'</p></form>'+
    joinForm(false)+'</div>'+msgHtml();
}

function statusOf(empId){var s=S.open.filter(function(x){return x.employee_id===empId})[0];if(!s)return {status:'out'};return {status:s.break_started_at?'break':'in',shift:s}}
function badge(st){return '<span class="team-badge st-'+st+'">'+(st==='in'?'Clocked in':st==='break'?'On break':'Clocked out')+'</span>'}
function empName(id){var e=S.employees.filter(function(x){return x.id===id})[0];return e?e.display_name:'Employee'}

function liveStrip(){
  var list=S.open.slice().sort(function(a,b){return new Date(a.clock_in)-new Date(b.clock_in)});
  var html='<section class="team-panel"><div class="team-panel-head"><h2>Who\'s clocked in right now</h2><span class="form-note">'+list.length+' of '+S.employees.filter(function(e){return e.active}).length+' active employees</span></div>';
  if(!list.length)return html+'<p class="team-empty">Nobody is clocked in right now.</p></section>';
  return html+'<div class="team-live-grid">'+list.map(function(s){
    var st=s.break_started_at?'break':'in';
    var br=(s.break_minutes||0)*60000;
    return '<div class="team-live-card st-'+st+'"><div class="team-live-name">'+esc(empName(s.employee_id))+'</div>'+badge(st)+
      '<div class="team-live-timer" data-elapsed="'+esc(s.clock_in)+'" data-break="'+br+'">'+elapsed(s.clock_in,br)+'</div><div class="form-note">Since '+esc(fmtTime(s.clock_in))+(s.break_started_at?' · break since '+esc(fmtTime(s.break_started_at)):'')+'</div></div>';
  }).join('')+'</div></section>';
}

// 'unlimited' is no longer sold, but a team still on it keeps its paid features.
var PLANS={pro:{name:'Team Pro',price:'$4.99'},unlimited:{name:'Team Unlimited',price:'$15'},ai:{name:'Team Unlimited AI',price:'$9.99'}};
function planOf(){var p=S.team&&S.team.plan;return PLANS[p]?p:'free'}
function hasBilling(){return !!(S.team&&S.team.stripe_customer_id)}
function billingBannerHtml(){
  var h='';
  if(billingNotice==='success')h+='<div class="team-billing-banner is-success" role="status"><strong>Thanks! Your subscription is being activated.</strong> Your new plan appears here within a minute. If it does not, reload the page.</div>';
  else if(billingNotice==='cancel')h+='<div class="team-billing-banner is-cancel" role="status">Checkout was canceled. Your plan has not changed.</div>';
  if(S.team&&S.team.subscription_status==='past_due')h+='<div class="team-billing-banner is-warn" role="alert"><div><strong>Payment past due.</strong> Your last subscription payment failed. Update your payment method to keep your plan.</div><button class="secondary" type="button" data-act="billing-portal">Update payment method</button></div>';
  return h;
}
function planBar(){
  var active=S.employees.filter(function(e){return e.active}).length,plan=planOf(),label,btns='';
  if(plan==='free'){
    label='Free plan · '+active+' / 5 active employees';
    btns='<button class="primary" type="button" data-act="pro">Upgrade</button>';
  }else{
    label=PLANS[plan].name+' ('+PLANS[plan].price+'/mo) · '+active+(plan==='pro'?' / 25 active employees':' active employee'+(active===1?'':'s'));
    if(plan!=='ai')btns='<button class="secondary" type="button" data-act="pro">Upgrade</button>';
  }
  if(hasBilling())btns+='<button class="secondary" type="button" data-act="billing-portal">Manage billing</button>';
  if(S.team.subscription_status==='past_due')label+=' · Payment past due';
  return billingBannerHtml()+'<div class="team-planbar"><div><strong>'+esc(S.team.name)+'</strong><span class="team-plan-label">'+esc(label)+'</span><span class="form-note">'+PLAN_NOTE+'</span></div>'+
    '<div class="actions">'+btns+'<button class="secondary" type="button" data-act="signout">Sign out</button></div></div>';
}

function roster(){
  var kurl=KIOSK_BASE+S.team.kiosk_token;
  var lockedMap={};((S.pinSecurity&&S.pinSecurity.locked_employees)||[]).forEach(function(le){lockedMap[le.employee_id]=le});
  var rows=S.employees.map(function(e){
    var st=statusOf(e.id).status,lk=lockedMap[e.id];
    var pinCell=lk?'<span class="team-badge st-locked">'+(lk.requires_manager_unlock?'Locked (unlock needed)':'PIN locked')+'</span>':(e.pin_set?'<span class="team-badge st-in">PIN set</span>':'<span class="team-badge st-break">No PIN</span>');
    return '<tr class="'+(e.active?'':'is-inactive')+'"><td><strong>'+esc(e.display_name)+'</strong>'+(e.active?'':' <span class="team-badge st-out">Inactive</span>')+'</td><td>'+money(num(e.hourly_rate))+'</td>'+
      '<td>'+pinCell+'</td><td>'+(e.user_id?'Linked':'—')+'</td><td>'+(e.active?badge(st):'—')+'</td>'+
      '<td class="team-row-actions">'+(lk?'<button class="primary small" type="button" data-unlock-emp="'+esc(e.id)+'">Unlock PIN</button>':'')+
      '<button class="secondary small" type="button" data-edit-emp="'+esc(e.id)+'">Edit</button><button class="secondary small" type="button" data-pin-emp="'+esc(e.id)+'">'+(e.pin_set?'Reset PIN':'Set PIN')+'</button>'+
      '<button class="secondary small" type="button" data-toggle-emp="'+esc(e.id)+'">'+(e.active?'Deactivate':'Reactivate')+'</button></td></tr>';
  }).join('');
  return '<section class="team-panel"><div class="team-panel-head"><h2>Team roster &amp; setup</h2><button class="primary" type="button" data-act="add-emp">Add employee</button></div>'+
    '<div class="table-wrap"><table class="data-table team-table"><thead><tr><th>Employee</th><th>Hourly rate</th><th>PIN</th><th>Phone login</th><th>Status</th><th>Actions</th></tr></thead><tbody>'+(rows||'<tr><td colspan="6">No employees yet. Add your first employee to get started.</td></tr>')+'</tbody></table></div>'+
    '<div class="team-share-grid"><div class="team-share"><h3>Kiosk link (shared tablet)</h3><p class="form-note">Open this link on the tablet at work. Anyone with the link still needs an employee\'s PIN to punch.</p><div class="team-copy-row"><input readonly value="'+esc(kurl)+'" aria-label="Kiosk URL" data-kiosk-url><button class="secondary small" type="button" data-act="copy-kiosk">Copy</button><button class="secondary small" type="button" data-act="rotate">Rotate link</button></div></div>'+
    '<div class="team-share"><h3>Employee invite code</h3><p class="form-note">Employees sign in at time-puncher.com/team/ and enter this code with their PIN to clock in from their phone.</p><div class="team-copy-row"><span class="team-code">'+esc(S.team.invite_code)+'</span><button class="secondary small" type="button" data-act="copy-invite">Copy</button><button class="secondary small" type="button" data-act="rotate-invite">Rotate code</button></div></div></div>'+
    '<details class="team-settings"><summary>Team settings</summary><form id="team-settings" class="team-form-row"><label class="field"><span>Team name</span><input name="name" maxlength="80" value="'+esc(S.team.name)+'" required></label>'+
    '<label class="field"><span>Weekly overtime after (hours)</span><input name="thr" type="number" min="1" max="168" step="0.5" value="'+esc(num(S.team.overtime_threshold_hours))+'"></label>'+
    '<label class="field"><span>Overtime multiplier</span><input name="mult" type="number" min="1" max="5" step="0.1" value="'+esc(num(S.team.overtime_multiplier))+'"></label><div class="actions"><button class="secondary" type="submit">Save settings</button></div></form></details>'+gpsSettings()+'</section>';
}

// Shown on paid plans, and on any plan while a shift still has images.
function imagesBtn(s,enabled){
  var n=imagesOf(s.id).length;if(!S.imagesReady||!s.id||(!enabled&&!n))return '';
  return '<button class="secondary small" type="button" data-images="'+esc(s.id)+'">'+(n?'Images ('+n+')':'Add image')+'</button>';
}

function shiftsPanel(){
  var p=payroll(S.team,S.employees,S.shifts);
  var opts=[['week','This week'],['last','Last week'],['biweekly','Biweekly (last + this week)'],['custom','Custom']];
  var empById={};S.employees.forEach(function(e){empById[e.id]=e});
  var rows=S.shifts.map(function(s){
    var h=s.clock_out?shiftHours(s):null;
    return '<tr><td>'+esc(empName(s.employee_id))+'</td><td>'+esc(fmtDate(s.clock_in))+'</td><td>'+esc(fmtTime(s.clock_in))+'</td><td>'+(s.clock_out?esc(fmtTime(s.clock_out))+(ymd(new Date(s.clock_out))!==ymd(new Date(s.clock_in))?' <span class="form-note">+1d</span>':''):'<span class="team-badge st-in">Open</span>')+'</td>'+
      '<td>'+(s.break_minutes||0)+'</td><td>'+(h==null?'—':hrs(h))+'</td><td>'+esc(s.source)+'</td>'+(gpsOn()?'<td class="team-loc">'+locCell(s)+'</td>':'')+'<td class="team-note">'+esc(s.note||'')+'</td>'+
      '<td><input type="checkbox" data-approve="'+esc(s.id)+'"'+(s.approved?' checked':'')+' aria-label="Approved"></td><td class="team-shift-btns is-pinned">'+imagesBtn(s,planOf()!=='free')+'<button class="secondary small" type="button" data-edit-shift="'+esc(s.id)+'">Edit</button></td></tr>';
  }).join('');
  var sumRows=p.rows.map(function(r){return '<tr><td>'+esc(r.emp.display_name)+'</td><td>'+r.shifts+'</td><td>'+hrs(r.reg)+'</td><td>'+hrs(r.ot)+'</td><td>'+hrs(r.total)+'</td><td>'+money(r.rate)+'</td><td>'+money(r.gross)+'</td></tr>'}).join('');
  return '<section class="team-panel"><div class="team-panel-head"><h2>Shifts &amp; payroll export</h2><button class="primary" type="button" data-act="add-shift">Add shift</button></div>'+
    '<div class="team-range"><div class="team-range-btns">'+opts.map(function(o){return '<button type="button" class="'+(S.range===o[0]?'primary':'secondary')+' small" data-range="'+o[0]+'">'+o[1]+'</button>'}).join('')+'</div>'+
    '<label class="field compact"><span>From</span><input type="date" data-from value="'+ymd(S.from)+'"></label><label class="field compact"><span>To</span><input type="date" data-to value="'+ymd(S.to)+'"></label>'+
    '<button class="secondary" type="button" data-act="csv">Export Payroll CSV</button><button class="primary" type="button" data-run-pay>Run payroll</button></div>'+
    '<div class="team-summary-grid"><div><span>Regular hours</span><strong>'+hrs(p.sum.reg)+'</strong></div><div><span>Overtime hours</span><strong>'+hrs(p.sum.ot)+'</strong></div><div><span>Total paid hours</span><strong>'+hrs(p.sum.total)+'</strong></div><div><span>Estimated gross pay</span><strong>'+money(p.sum.gross)+'</strong></div></div>'+
    '<p class="form-note">Overtime is counted per employee per week (Monday–Sunday) above '+hrs(p.thr).replace(/\.00$/,'')+' hours at '+p.mult+'×. Gross pay is before taxes and deductions. Open shifts are not included in totals.</p>'+
    '<div class="table-wrap"><table class="data-table team-table"><thead><tr><th>Employee</th><th>Shifts</th><th>Regular</th><th>Overtime</th><th>Total hours</th><th>Rate</th><th>Gross pay</th></tr></thead><tbody>'+(sumRows||'<tr><td colspan="7">No employees.</td></tr>')+'<tr class="team-total"><td>Total</td><td></td><td>'+hrs(p.sum.reg)+'</td><td>'+hrs(p.sum.ot)+'</td><td>'+hrs(p.sum.total)+'</td><td></td><td>'+money(p.sum.gross)+'</td></tr></tbody></table></div>'+
    '<h3 class="team-subhead">Shifts</h3>'+(S.imagesReady&&planOf()==='free'?'<p class="form-note">Want screenshots or photos attached to shifts? <button class="link-btn" type="button" data-act="pro">See Team Pro</button></p>':'')+'<div class="table-wrap"><table class="data-table team-table"><thead><tr><th>Employee</th><th>Date</th><th>In</th><th>Out</th><th>Break (min)</th><th>Hours</th><th>Source</th>'+(gpsOn()?'<th>Location</th>':'')+'<th>Note</th><th>Approved</th><th class="is-pinned"></th></tr></thead><tbody>'+(rows||'<tr><td colspan="11">No shifts in this date range.</td></tr>')+'</tbody></table></div></section>';
}

function pinReasonLabel(r){
  return {wrong_pin:'Wrong PIN',employee_locked_15m:'Attempt while employee locked (15 min)',team_locked_15m:'Attempt while team locked (15 min)',employee_locked_manager:'Attempt while manager unlock required',team_locked_manager:'Attempt while team unlock required'}[r]||r||'Failed attempt';
}
function pinSecurityPanel(){
  var sec=S.pinSecurity;
  if(!sec)return '';
  var lockedEmps=sec.locked_employees||[];
  var attempts=sec.recent_attempts||[];
  var alerts='';
  if(sec.team_locked){
    var tMsg=sec.team_requires_manager_unlock?'Team PIN entry is locked after 3 lockouts today and requires manager unlock.':('Team PIN entry is temporarily locked until '+fmtTime(sec.team_locked_until)+' after too many wrong PINs.');
    alerts+='<div class="team-sec-alert"><div><strong>Team PIN entry locked</strong><p>'+esc(tMsg)+'</p></div><button class="primary small" type="button" data-act="unlock-team">Unlock team PIN entry</button></div>';
  }
  if(lockedEmps.length){
    alerts+='<div class="team-sec-locked-list">'+lockedEmps.map(function(le){
      var eMsg=le.requires_manager_unlock?'Locked after 3 lockouts today — manager unlock required.':('Temporarily locked until '+fmtTime(le.locked_until)+'.');
      return '<div class="team-sec-locked-item"><div><strong>'+esc(le.display_name)+'</strong> <span class="team-badge st-locked">'+(le.requires_manager_unlock?'Manager unlock needed':'Locked')+'</span><p class="form-note">'+esc(eMsg)+'</p></div><button class="primary small" type="button" data-unlock-emp="'+esc(le.employee_id)+'">Unlock PIN</button></div>';
    }).join('')+'</div>';
  }
  var rows=attempts.map(function(a){
    return '<tr><td>'+esc(fmtDateTime(a.created_at))+'</td><td>'+esc(a.employee_name||'Unknown')+'</td><td>'+esc(a.source==='invite'?'Invite code':'Kiosk')+'</td><td>'+esc(pinReasonLabel(a.reason))+'</td></tr>';
  }).join('');
  return '<section class="team-panel"><div class="team-panel-head"><h2>PIN security &amp; recent failed attempts</h2><span class="form-note">5 wrong PINs / 15 min locks employee · 10 / 15 min locks team · 3 lockouts/day requires manager unlock</span></div>'+
    alerts+
    '<div class="table-wrap"><table class="data-table team-table"><thead><tr><th>Time</th><th>Employee</th><th>Source</th><th>Details</th></tr></thead><tbody>'+(rows||'<tr><td colspan="4">No recent failed PIN attempts.</td></tr>')+'</tbody></table></div></section>';
}

function priceBtn(tier){
  var plan=planOf(),p=PLANS[tier];
  var subbed=hasBilling()&&['active','trialing','past_due'].indexOf(S.team.subscription_status)>=0;
  if(plan===tier)return '<button class="secondary" type="button" disabled>Current plan</button>';
  if(subbed)return '<button class="secondary" type="button" data-act="billing-portal">Switch to '+p.name+' in billing</button>';
  return '<button class="primary" type="button" data-tier="'+tier+'">Choose '+p.name+' ('+p.price+'/mo)</button>';
}
function priceCard(tier,items,featured){
  return '<div class="team-price-card'+(featured?' is-featured':'')+(planOf()===tier?' is-current':'')+'"><h3>'+PLANS[tier].name+'</h3><p class="team-price"><strong>'+PLANS[tier].price+'</strong><span>/month</span></p><ul>'+items.map(function(x){return '<li>'+x+'</li>'}).join('')+'</ul>'+priceBtn(tier)+'</div>';
}
function managerView(){
  return (demo?'<p class="team-demo-banner">Preview with sample data (local only)</p>':'')+planBar()+msgHtml()+alertsPanel()+liveStrip()+schedulePanel()+'<div data-ai-slot></div>'+roster()+pinSecurityPanel()+shiftsPanel()+payPanel()+
    '<dialog class="tp-dialog" id="team-dialog"></dialog><dialog class="tp-dialog team-pricing-dialog" id="pro-dialog" aria-labelledby="pro-dialog-title"><div class="team-pricing-head"><h2 id="pro-dialog-title">Choose your team plan</h2><button class="secondary small" type="button" data-act="close-pro" aria-label="Close pricing">Close</button></div>'+
    '<p class="form-note">Flat monthly price per team. Billed securely through Stripe. Cancel anytime.</p>'+
    '<div class="team-pricing-grid">'+
    priceCard('pro',['Up to 25 active employees','PIN kiosk + phone clock-in','Schedules and shift swaps','GPS at clock-in','Pay runs and pay stubs','Screenshots and photos on shifts','AI weekly summary','Shift approvals','Payroll CSV export','Cancel anytime'])+
    priceCard('ai',['Unlimited active employees','Everything in Pro','Ask the AI assistant anything: payroll, your team or any other topic','300 questions a month','Cancel anytime'],true)+
    '</div><p class="acct-msg team-billing-msg" id="pro-dialog-msg" role="status" aria-live="polite"></p>'+
    (hasBilling()&&planOf()!=='free'?'<p class="form-note">Already subscribed? Use <button class="link-btn" type="button" data-act="billing-portal">Manage billing</button> to switch plans, update your card or cancel.</p>':'')+
    '</dialog>';
}

function employeeView(){
  var m=S.memberships[0];
  if(!m)return '<div class="team-setup-grid">'+joinForm(false)+'<div class="acct-card"><h2>Managing a team?</h2><p>Create a free team for up to 5 active employees.</p><div class="actions"><button class="secondary" type="button" data-act="show-setup">Create a team</button><button class="secondary" type="button" data-act="signout">Sign out</button></div></div></div>'+msgHtml();
  var open=S.empOpen,st=!open?'out':open.break_started_at?'break':'in';
  var btns=st==='out'?'<button class="primary team-big-btn" data-punch="clock_in">Clock In</button>':
    st==='in'?'<button class="secondary team-big-btn" data-punch="start_break">Start Break</button><button class="primary team-big-btn" data-punch="clock_out">Clock Out</button>':
    '<button class="primary team-big-btn" data-punch="end_break">End Break</button><button class="secondary team-big-btn" data-punch="clock_out">Clock Out</button>';
  var timer=open?'<div class="team-emp-timer" data-elapsed="'+esc(open.clock_in)+'" data-break="'+((open.break_minutes||0)*60000+(open.break_started_at?0:0))+'">'+elapsed(open.clock_in,(open.break_minutes||0)*60000)+'</div><p class="form-note">Clocked in at '+esc(fmtTime(open.clock_in))+(open.break_started_at?' · on break since '+esc(fmtTime(open.break_started_at)):'')+'</p>':'<p class="form-note">You are clocked out.</p>';
  var mon=startOfWeek(new Date()),wk=(S.empShifts||[]).filter(function(s){return new Date(s.clock_in)>=mon});
  var wkH=wk.reduce(function(a,s){return a+(s.clock_out?shiftHours(s):shiftHours(s,Date.now()))},0);
  var imgs=S.imagesReady&&(m.images_enabled||S.images.length>0);
  var rows=(S.empShifts||[]).map(function(s){return '<tr><td>'+esc(fmtDate(s.clock_in))+'</td>'+(imgs?'<td class="team-shift-btns">'+imagesBtn(s,m.images_enabled&&m.active&&!s.approved)+'</td>':'')+'<td>'+esc(fmtTime(s.clock_in))+'</td><td>'+(s.clock_out?esc(fmtTime(s.clock_out)):'<span class="team-badge st-in">Open</span>')+'</td><td>'+(s.break_minutes||0)+'</td><td>'+(s.clock_out?hrs(shiftHours(s)):'—')+'</td><td>'+(s.approved?'Yes':'—')+'</td></tr>'}).join('');
  return (demo?'<p class="team-demo-banner">Preview with sample data (local only)</p>':'')+'<div class="team-planbar"><div><strong>'+esc(m.team_name)+'</strong><span class="team-plan-label">'+esc(m.display_name)+'</span></div><div class="actions"><button class="secondary" type="button" data-act="signout">Sign out</button></div></div>'+msgHtml()+
    '<section class="team-panel team-emp-clock"><h2>My time clock</h2>'+badge(st)+timer+'<div class="team-emp-btns">'+btns+'</div>'+(m.gps_enabled?'<p class="form-note">Your manager asks for your location when you clock in or out. It is saved only at that moment and deleted after 90 days. You can say no and still clock in.</p>':'')+'</section>'+(m.active?mySchedulePanel():'')+
    '<section class="team-panel"><div class="team-panel-head"><h2>My recent shifts</h2><span class="form-note">This week: <strong>'+hrs(wkH)+'</strong> hours</span></div><div class="table-wrap"><table class="data-table team-table"><thead><tr><th>Date</th>'+(imgs?'<th>Images</th>':'')+'<th>In</th><th>Out</th><th>Break (min)</th><th>Hours</th><th>Approved</th></tr></thead><tbody>'+(rows||'<tr><td colspan="'+(imgs?7:6)+'">No shifts yet.</td></tr>')+'</tbody></table></div>'+(imgs&&m.images_enabled?'<p class="form-note">Add screenshots or photos to a shift to show the work you did. Your manager can see them.</p>':'')+'</section>'+myStubsPanel()+'<dialog class="tp-dialog" id="team-dialog"></dialog>';
}

function render(){
  clearInterval(tick);
  if(demo==='signedout'){app.innerHTML=authCard();bindCommon();return}
  if(demo==='manager'||demo==='employee'){
    if(!S.team){var d=demoData(demo);S.team=d.team;S.employees=d.employees;S.shifts=d.shifts.filter(function(s){return new Date(s.clock_in)>=S.from});S.allShifts=d.shifts;S.open=d.open;S.history=d.history.concat(d.shifts);S.historyFrom=addDays(startOfWeek(new Date()),-28);S.pinSecurity=d.pinSecurity;if(new URLSearchParams(location.search).get('plan'))S.team.plan=new URLSearchParams(location.search).get('plan');
      S.imagesReady=true;S.images=d.shifts.filter(function(s){return s.employee_id==='e2'&&s.clock_out}).slice(-1).map(function(s){return {id:'img1',shift_id:s.id,uploaded_by:'demo-emp',path:'demo',created_at:s.clock_out,expires_at:addDays(new Date(s.clock_out),90).toISOString()}});
      S.memberships=[{team_id:'demo-team',team_name:d.team.name,employee_id:'e2',display_name:'Jordan Lee',active:true,images_enabled:true,gps_enabled:true}];
      opsDemo(d);
      S.empOpen={clock_in:new Date(Date.now()-2.4*3600000).toISOString(),break_started_at:null,break_minutes:0};
      S.empShifts=d.shifts.filter(function(s){return s.employee_id==='e2'&&s.clock_out}).sort(function(a,b){return new Date(b.clock_in)-new Date(a.clock_in)});
      S.empShifts.unshift({id:'eo',clock_in:S.empOpen.clock_in,clock_out:null,break_minutes:0,approved:false});
    }
    app.innerHTML=demo==='manager'?managerView():employeeView();if(demo==='manager')mountAi();bindCommon();startTick();return;
  }
  if(!user){app.innerHTML=authCard();bindCommon();return}
  if(S.view==='employee'||(!S.team&&S.memberships.length&&!S.forceManagerSetup)){app.innerHTML=employeeView();bindCommon();startTick();return}
  if(!S.team){app.innerHTML=setupView();bindCommon();return}
  app.innerHTML=managerView();mountAi();bindCommon();startTick();
}
function startTick(){tick=setInterval(function(){$$('[data-elapsed]').forEach(function(el){el.textContent=elapsed(el.getAttribute('data-elapsed'),+el.getAttribute('data-break')||0)})},1000)}

/* ---------- dialogs ---------- */
function dialog(html){var d=$('#team-dialog');d.innerHTML=html;if(!d.open)d.showModal();return d}
function empDialog(emp){
  var d=dialog('<h2>'+(emp?'Edit employee':'Add employee')+'</h2><form id="emp-form"><label class="field"><span>Name</span><input name="name" maxlength="80" required value="'+esc(emp?emp.display_name:'')+'"></label>'+
    '<label class="field"><span>Hourly rate ($)</span><input name="rate" type="number" min="0" step="0.01" value="'+esc(emp?num(emp.hourly_rate):'')+'" placeholder="0.00"></label>'+
    (emp?'':'<label class="field"><span>4-digit PIN (optional)</span><input name="pin" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="off"></label>')+
    '<div class="actions"><button class="primary" type="submit">Save</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  $('[data-close]',d).onclick=function(){d.close()};
  $('#emp-form',d).onsubmit=async function(e){e.preventDefault();var f=e.target,m=$('.acct-msg',f);m.textContent='Saving…';
    if(demo){d.close();return flash('Preview mode: changes are not saved.')}
    try{
      var name=f.name.value.trim(),rate=Math.max(0,num(f.rate.value));
      if(!name)throw new Error('Enter a name.');
      if(emp){var u=await C.from('team_employees').update({display_name:name,hourly_rate:rate}).eq('id',emp.id);if(u.error)throw u.error}
      else{
        var pin=f.pin.value.trim();if(pin&&!/^[0-9]{4,6}$/.test(pin))throw new Error('PIN must be 4 to 6 digits.');
        var ins=await C.from('team_employees').insert({team_id:S.team.id,display_name:name,hourly_rate:rate}).select('id').single();if(ins.error)throw ins.error;
        if(pin){var p=await C.rpc('set_employee_pin',{p_employee_id:ins.data.id,p_pin:pin});if(p.error)throw p.error}
      }
      d.close();await reload();flash(emp?'Employee updated.':'Employee added.');
    }catch(err){m.textContent=errText(err);m.classList.add('error')}
  };
}
function pinDialog(emp){
  var d=dialog('<h2>'+(emp.pin_set?'Reset':'Set')+' PIN for '+esc(emp.display_name)+'</h2><form id="pin-form"><label class="field"><span>New PIN (4 to 6 digits)</span><input name="pin" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="off" required></label><p class="form-note">Each employee needs a different PIN, because the PIN identifies them when they join with the invite code.</p><div class="actions"><button class="primary" type="submit">Save PIN</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  $('[data-close]',d).onclick=function(){d.close()};
  $('#pin-form',d).onsubmit=async function(e){e.preventDefault();var f=e.target,m=$('.acct-msg',f);
    var pin=f.pin.value.trim();if(!/^[0-9]{4,6}$/.test(pin)){m.textContent='PIN must be 4 to 6 digits.';m.classList.add('error');return}
    if(demo){d.close();return flash('Preview mode: changes are not saved.')}
    var p=await C.rpc('set_employee_pin',{p_employee_id:emp.id,p_pin:pin});
    if(p.error){m.textContent=errText(p.error);m.classList.add('error');return}
    d.close();await reload();flash('PIN saved for '+emp.display_name+'.');
  };
}
function shiftDialog(s,preset){
  var isNew=!s;preset=preset||{};
  var empOpts=S.employees.filter(function(e){return e.active||(s&&e.id===s.employee_id)}).map(function(e){return '<option value="'+esc(e.id)+'"'+((s?s.employee_id:preset.employee_id)===e.id?' selected':'')+'>'+esc(e.display_name)+'</option>'}).join('');
  var d=dialog('<h2>'+(isNew?'Add shift':'Edit shift')+'</h2><form id="shift-form"><label class="field"><span>Employee</span><select name="emp"'+(isNew?'':' disabled')+'>'+empOpts+'</select></label>'+
    '<label class="field"><span>Clock in</span><input type="datetime-local" name="cin" required value="'+esc(s?toLocalInput(s.clock_in):preset.day?preset.day+'T09:00':'')+'"></label>'+
    '<label class="field"><span>Clock out</span><input type="datetime-local" name="cout" value="'+esc(s?toLocalInput(s.clock_out):'')+'"></label>'+
    '<label class="field"><span>Break (minutes)</span><input type="number" name="brk" min="0" step="1" value="'+esc(s?s.break_minutes||0:0)+'"></label>'+
    '<label class="field"><span>Note</span><input name="note" maxlength="500" value="'+esc(s&&s.note||'')+'"></label>'+
    '<div class="actions"><button class="primary" type="submit">Save</button>'+(isNew?'':'<button class="secondary danger" type="button" data-del>Delete shift</button>')+'<button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  $('[data-close]',d).onclick=function(){d.close()};
  var del=$('[data-del]',d);if(del)del.onclick=async function(){if(!confirm('Delete this shift?'))return;if(demo){d.close();return}
    var r=await C.from('team_shifts').delete().eq('id',s.id);if(r.error){$('.acct-msg',d).textContent=errText(r.error);return}d.close();await reload();flash('Shift deleted.');};
  $('#shift-form',d).onsubmit=async function(e){e.preventDefault();var f=e.target,m=$('.acct-msg',f);
    var cin=fromLocalInput(f.cin.value),cout=fromLocalInput(f.cout.value);
    if(!cin){m.textContent='Enter a clock-in time.';return}
    if(cout&&new Date(cout)<new Date(cin)){m.textContent='Clock out must be after clock in.';return}
    if(demo){d.close();return flash('Preview mode: changes are not saved.')}
    var row={clock_in:cin,clock_out:cout,break_minutes:Math.max(0,parseInt(f.brk.value,10)||0),note:f.note.value.trim()||null};
    if(cout)row.break_started_at=null;
    var r;
    if(isNew){row.team_id=S.team.id;row.employee_id=f.emp.value;row.source='manager';r=await C.from('team_shifts').insert(row)}
    else r=await C.from('team_shifts').update(row).eq('id',s.id);
    if(r.error){m.textContent=/duplicate|unique/i.test(r.error.message)?'That employee already has an open shift.':errText(r.error);m.classList.add('error');return}
    d.close();await reload();flash('Shift saved.');
  };
}

/* ---------- missed-punch alerts (rules, no AI) ---------- */
var DISMISSED='tp-team-dismissed';
function dismissed(){try{return JSON.parse(localStorage.getItem(DISMISSED))||[]}catch(e){return []}}
function dismissAlert(k){try{localStorage.setItem(DISMISSED,JSON.stringify([k].concat(dismissed()).slice(0,300)))}catch(e){}}
function span(h){return h<1?Math.max(1,Math.round(h*60))+' minute'+(Math.round(h*60)>1?'s':''):(Math.round(h*10)/10)+' hours'}
function findAlerts(){
  var now=Date.now(),H=3600000,out=[],since=now-14*24*H,byEmp={},days={},team={};
  // at: when it happened. live: hours so far, for shifts that are open now (listed first, then late starts).
  function add(key,e,text,shift,at,day,live){out.push({key:key,employee_id:e,text:text,shift:shift||null,at:at,day:day||null,live:live||0})}
  S.open.forEach(function(s){
    var t=new Date(s.clock_in).getTime(),h=(now-t)/H,br=s.break_started_at?(now-new Date(s.break_started_at))/H:0;
    if(h>=12)add('open:'+s.id,s.employee_id,'has been clocked in for '+Math.floor(h)+' hours, since '+fmtDateTime(s.clock_in)+'. Possible missed clock-out.',s,t,null,h);
    else if(br>=2)add('break:'+s.break_started_at+s.id,s.employee_id,'has been on break for '+span(br)+'. Possible missed end of break.',s,t,null,br);
  });
  S.history.forEach(function(s){
    var t=new Date(s.clock_in).getTime(),d=ymd(new Date(s.clock_in));
    (days[s.employee_id]=days[s.employee_id]||{})[d]=1;team[d]=1;
    if(t>=since)(byEmp[s.employee_id]=byEmp[s.employee_id]||[]).push(s);
    if(t<since||s.approved||!s.clock_out)return;
    var len=(new Date(s.clock_out)-t)/H;
    if(len>=16)add('long:'+s.id+s.clock_out,s.employee_id,'worked '+span(len)+' in one shift on '+fmtDate(s.clock_in)+'. Possible missed clock-out.',s,t);
    else if(len<5/60)add('short:'+s.id+s.clock_out,s.employee_id,'clocked out after '+span(len)+' on '+fmtDate(s.clock_in)+'.',s,t);
  });
  Object.keys(byEmp).forEach(function(id){
    var l=byEmp[id].slice().sort(function(a,b){return new Date(a.clock_in)-new Date(b.clock_in)});
    // Compare with every earlier shift, not only the one before: a long shift can reach past the next one. One alert per shift.
    for(var i=1;i<l.length;i++)for(var j=i-1;j>=0;j--){var a=l[j],b=l[i],t=new Date(b.clock_in).getTime();
      if(t>=(a.clock_out?new Date(a.clock_out).getTime():now)||(a.approved&&b.approved))continue;
      add('over:'+a.id+b.id+a.clock_out+b.clock_in,id,a.clock_out?'has two shifts that overlap on '+fmtDate(b.clock_in)+'.':'has a shift on '+fmtDate(b.clock_in)+' that overlaps one still open since '+fmtDateTime(a.clock_in)+'.',a.clock_out?b:a,t);break}
  });
  // Scheduled, but no clock-in 15 minutes after the start. Skipped if shifts could not load, because the person may have worked.
  if(!S.historyError)S.nowSched.forEach(function(s){
    var a=new Date(s.starts_at).getTime(),z=new Date(s.ends_at).getTime(),e=S.employees.filter(function(x){return x.id===s.employee_id})[0];
    if(!e||!e.active||a>now-900000||a<now-24*H)return;
    if(S.history.concat(S.open,S.shifts).some(function(x){return x.employee_id===e.id&&new Date(x.clock_in)<z&&(!x.clock_out||new Date(x.clock_out)>a-3*H)}))return;
    add('late:'+s.id,e.id,'was scheduled for '+dateTimes(s.starts_at,s.ends_at)+' but has not clocked in.',null,a,ymd(new Date(s.starts_at)),1);
  });
  // Worked this weekday three weeks running, but no punches this time (and the team did work that day).
  if(S.historyFrom)S.employees.forEach(function(e){
    if(!e.active)return;var mine=days[e.id]||{};
    for(var n=1;n<=7;n++){var d=addDays(new Date(),-n),k=ymd(d);
      if(team[k]&&!mine[k]&&[7,14,21].every(function(w){return mine[ymd(addDays(d,-w))]}))add('none:'+e.id+k,e.id,'has no punches on '+fmtDate(d)+', a day they usually work.',null,d.getTime(),k)}
  });
  var gone=dismissed();
  return out.filter(function(a){return gone.indexOf(a.key)<0}).sort(function(a,b){return b.live-a.live||b.at-a.at});
}
function drawAlerts(){var el=$('[data-alerts]',app);if(el)el.outerHTML=alertsPanel()}
function alertsPanel(){
  if(!S.history.length&&!S.open.length&&!S.nowSched.length&&!S.historyError)return '';
  var l=findAlerts(),max=6;
  var head='<section class="team-panel" data-alerts><div class="team-panel-head"><h2>Possible missed punches</h2><span class="form-note">Last 14 days</span></div>'+
    (S.historyError?'<div class="team-billing-banner is-warn" role="alert"><div><strong>Recent shifts could not be loaded.</strong> Some missed punches may not show here.</div><button class="secondary" type="button" data-act="retry-history">Try again</button></div>':'');
  if(!l.length)return S.historyError?head+'</section>':head+'<p class="team-empty">Nothing to check. Every shift looks normal.</p></section>';
  return head+'<ul class="team-alerts">'+l.slice(0,max).map(function(a){
    return '<li><p><strong>'+esc(empName(a.employee_id))+'</strong> '+esc(a.text)+'</p><div class="team-alert-btns"><button class="secondary small" type="button" data-fix="'+esc(a.key)+'">'+(a.shift?'Fix shift':'Add shift')+'</button><button class="link-btn" type="button" data-dismiss="'+esc(a.key)+'">Dismiss</button></div></li>'}).join('')+'</ul>'+
    (l.length>max?'<p class="form-note">And '+(l.length-max)+' more. They appear here as you clear these.</p>':'')+'</section>';
}

/* ---------- AI assistant: weekly summary (Pro and up) and questions (Team Unlimited AI) ---------- */
var ai=null,ASK_LIMIT=300;
function plain(t){return String(t==null?'':t).replace(/\s+/g,' ').trim()}
function weekLabel(mon){var o={month:'short',day:'numeric'};return mon.toLocaleDateString('en-US',o)+' to '+addDays(mon,6).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}
function shiftsIn(mon){var a=mon.getTime(),b=addDays(mon,7).getTime();return S.history.filter(function(s){var t=new Date(s.clock_in).getTime();return t>=a&&t<b})}
function totalsLine(p){return hrs(p.sum.total)+' total hours, '+hrs(p.sum.reg)+' regular, '+hrs(p.sum.ot)+' overtime, '+money(p.sum.gross)+' estimated gross pay'}
// Joins as many lines as fit in max characters and says how many were left out.
function fitLines(lines,max,what){
  var out='',n=0;max-=60;
  while(n<lines.length&&out.length+lines[n].length+1<=max)out+='\n'+lines[n++];
  return out+(n<lines.length?'\n('+(lines.length-n)+' more '+what+' left out)':'');
}
function weekFacts(mon,rates,max){
  var p=payroll(S.team,S.employees,shiftsIn(mon)),out='Week of '+weekLabel(mon)+(addDays(mon,7)>new Date()?' (this week, not finished)':'')+': '+totalsLine(p);
  var rows=p.rows.filter(function(r){return r.shifts});
  // If a large team does not fit, keep the people with the most hours. The totals above always cover everyone.
  if(max)rows.sort(function(a,b){return b.total-a.total});
  var lines=rows.map(function(r){return '- '+plain(r.emp.display_name)+': '+r.shifts+' shift'+(r.shifts===1?'':'s')+', '+hrs(r.total)+' hours, '+hrs(r.ot)+' overtime, '+money(r.gross)+' gross'+(rates?', '+money(r.rate)+' an hour':'')});
  return out+fitLines(lines,max?max-out.length:Infinity,'employees, already counted in the totals,');
}
function commonFacts(){
  return 'Team: '+plain(S.team.name)+'\nActive employees: '+S.employees.filter(function(e){return e.active}).length+'\nOvertime rule in use: hours over '+num(S.team.overtime_threshold_hours)+' in a Monday to Sunday week are paid at '+num(S.team.overtime_multiplier)+' times the hourly rate';
}
function openFacts(){return S.open.length?'Clocked in now: '+S.open.length+fitLines(S.open.map(function(s){return '- '+plain(empName(s.employee_id))+' since '+fmtDateTime(s.clock_in)+(s.break_started_at?', on break since '+fmtTime(s.break_started_at):'')}),6000,'people'):'Nobody is clocked in now.'}
// With a week, only what happened in that week.
function alertFacts(mon){
  var l=findAlerts(),head='Possible missed punches'+(mon?' in that week':'');
  if(mon){var from=mon.getTime(),to=addDays(mon,7).getTime();l=l.filter(function(a){return a.at>=from&&a.at<to})}
  l=l.slice(0,20);
  if(!l.length)return head+(S.historyError?': could not be checked.':': none found.');
  return head+':\n'+l.map(function(a){return '- '+plain(empName(a.employee_id))+' '+a.text}).join('\n');
}
var HISTORY_WARNING='Recent shifts could not be loaded just now, so the figures here may be missing shifts or out of date. Say so in the answer.';
function unapproved(list){return list.filter(function(s){return s.clock_out&&!s.approved}).length}
function summaryFacts(mon){
  var prev=addDays(mon,-7),sh=shiftsIn(mon),thisWeek=addDays(mon,7)>new Date(),out=[];
  if(shiftsIn(prev).length)out.push('The week before: '+totalsLine(payroll(S.team,S.employees,shiftsIn(prev))));
  out.push('Finished shifts not approved yet this week: '+unapproved(sh)+' of '+sh.filter(function(s){return s.clock_out}).length);
  if(thisWeek)out.push(openFacts());
  out.push(alertFacts(mon));
  if(S.historyError)out.push(HISTORY_WARNING);
  // The Worker accepts up to 30,000 characters. The list of employees gets whatever room is left.
  var rest=out.join('\n\n'),top=commonFacts();
  return [top,weekFacts(mon,false,28000-top.length-rest.length),rest].join('\n\n');
}
function askFacts(){
  var mon=startOfWeek(new Date()),base=[commonFacts(),openFacts(),alertFacts()],weeks=[],shifts=[];
  if(S.historyError)base.push(HISTORY_WARNING);
  for(var i=0;i<5;i++){var w=addDays(mon,-7*i);if(shiftsIn(w).length)weeks.push(weekFacts(w,i===0))}
  var idle=S.employees.filter(function(e){return e.active&&!shiftsIn(mon).some(function(s){return s.employee_id===e.id&&s.clock_out})});
  if(idle.length&&!S.historyError)base.push('No finished shifts yet this week: '+idle.map(function(e){return plain(e.display_name)+' ('+money(num(e.hourly_rate))+' an hour)'}).join(', '));
  S.history.filter(function(s){return s.clock_out&&new Date(s.clock_in)>=addDays(mon,-7)}).forEach(function(s){
    shifts.push('- '+plain(empName(s.employee_id))+', '+fmtDate(s.clock_in)+', '+fmtTime(s.clock_in)+' to '+fmtTime(s.clock_out)+', break '+(s.break_minutes||0)+' min, '+hrs(shiftHours(s))+' hours, '+(s.approved?'approved':'not approved'))});
  var plan=schedFacts();if(plan)base.push(plan);
  // Newest first. Drop the oldest detail if a large team would not fit.
  var out=base.concat(weeks).join('\n\n');
  while(out.length>24000&&weeks.length>1){weeks.pop();out=base.concat(weeks).join('\n\n')}
  out=out.slice(0,24000);
  if(shifts.length){var part='\n\nShifts this week and last week:',cut=false;
    shifts.forEach(function(l){if(cut)return;if(out.length+part.length+l.length>29000){cut=true;part+='\n(older shifts left out)';return}part+='\n'+l});out+=part}
  return out;
}
// Shows the assistant's text safely: everything is escaped first, then bold and simple lists are added.
function rich(t){
  var html='',list='';
  function close(){if(list){html+='</'+list+'>';list=''}}
  String(t||'').split(/\n/).forEach(function(line){
    var l=line.trim();if(!l){close();return}
    var m=/^(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(l),k=m?(m[1]?'ol':'ul'):'',x=esc(m?m[2]:l.replace(/^#+\s*/,'')).replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>');
    if(!m){close();html+='<p>'+x+'</p>';return}
    if(list!==k){close();html+='<'+k+(m[1]&&m[1]!=='1'?' start="'+m[1]+'"':'')+'>';list=k}
    html+='<li>'+x+'</li>';
  });
  close();return html;
}
async function aiPost(kind,body){
  var gs=await C.auth.getSession(),tok=gs&&gs.data&&gs.data.session&&gs.data.session.access_token;
  if(!tok)throw new Error('Please sign in again.');
  body.team_id=S.team.id;body.today=new Date().toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric'});
  var res=await fetch('/api/ai/'+kind,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify(body)}),data=null;
  try{data=await res.json()}catch(e){}
  if(!res.ok||!data||data.error){var er=new Error((data&&data.error)||'The assistant is not available right now. Try again later.');er.left=data&&data.left;throw er}
  return data;
}
var IDEAS=['Who is close to overtime this week?','What will payroll come to this week?','What should I fix before I run payroll?','When do I have to pay overtime?'];
function buildAi(){
  var plan=planOf(),el=document.createElement('section'),mon=startOfWeek(new Date());
  el.className='team-panel team-ai';
  ai={key:S.team.id+plan+ymd(mon),el:el,chat:[],busy:false,saved:{},week:addDays(mon,-7),left:null};
  if(plan==='free'){
    el.innerHTML='<div class="team-panel-head"><h2>AI assistant</h2><button class="secondary" type="button" data-act="pro">See plans</button></div><p class="team-empty">Get a written summary of every week with Team Pro. With Team Unlimited AI, ask about payroll, your team or anything else.</p>';
    return;
  }
  el.innerHTML='<div class="team-panel-head"><h2>AI assistant</h2><span class="form-note" data-left></span></div>'+
    '<div class="team-ai-sum"><div class="team-ai-sumhead"><h3>Weekly summary</h3><div class="team-range-btns"><button type="button" class="small" data-week="last">Last week</button><button type="button" class="small" data-week="this">This week so far</button></div></div><div class="team-ai-text" data-sum aria-live="polite"></div><div class="actions"><button class="secondary" type="button" data-write></button></div><p class="acct-msg" data-sum-msg role="status"></p></div>'+
    (plan==='ai'?'<div class="team-ai-ask"><div class="team-ai-sumhead"><h3>Ask anything</h3><button class="link-btn" type="button" data-newchat hidden>New chat</button></div><div class="team-ai-log" role="log" aria-live="polite" hidden></div><div class="team-ai-ideas">'+IDEAS.map(function(q){return '<button class="secondary small" type="button" data-idea>'+esc(q)+'</button>'}).join('')+'</div>'+
      '<form class="team-ai-form"><label class="field"><span>Your question</span><textarea name="q" rows="2" maxlength="2000" placeholder="Ask about payroll, your team or anything else"></textarea></label><button class="primary" type="submit">Ask</button></form><p class="acct-msg" data-ask-msg role="status"></p></div>':
      '<p class="form-note">Want to ask questions too? Team Unlimited AI answers questions about payroll, your team or anything else. <button class="link-btn" type="button" data-act="pro">See the plan</button></p>')+
    '<p class="form-note">Answers are written by Claude, an AI from Anthropic. When you use it, your team\'s names, hours, schedule and pay are sent to Anthropic'+(plan==='ai'?' with your question. Leave out passwords and Social Security numbers':'')+'. AI can make mistakes, so check anything important. This is not legal or tax advice.</p>';
  $$('[data-week]',el).forEach(function(b){b.onclick=function(){ai.week=b.getAttribute('data-week')==='this'?mon:addDays(mon,-7);drawSummary()}});
  $('[data-write]',el).onclick=writeSummary;
  var f=$('.team-ai-form',el);
  if(f){
    f.onsubmit=function(e){e.preventDefault();ask(f.q.value)};
    f.q.onkeydown=function(e){if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&matchMedia('(pointer:fine)').matches){e.preventDefault();ask(f.q.value)}};
    $$('[data-idea]',el).forEach(function(b){b.onclick=function(){ask(b.textContent)}});
    $('[data-newchat]',el).onclick=function(){if(ai.busy)return;ai.chat=[];drawChat();$('[data-ask-msg]',el).textContent=''};
  }
  drawSummary();loadAi(ai);
}
async function loadAi(me){
  if(demo){me.left=ASK_LIMIT;drawLeft();return}
  var month=new Date().toISOString().slice(0,7)+'-01',mon=startOfWeek(new Date());
  var rs=await Promise.all([C.from('team_weekly_summaries').select('week_start,summary,created_at').eq('team_id',S.team.id).gte('week_start',ymd(addDays(mon,-7))),C.from('team_ai_usage').select('used').eq('team_id',S.team.id).eq('period',month).eq('kind','ask')]);
  if(me!==ai)return;
  (rs[0].data||[]).forEach(function(x){if(!me.saved[x.week_start])me.saved[x.week_start]=x});
  if(!rs[1].error&&me.left===null){me.left=Math.max(0,ASK_LIMIT-(rs[1].data[0]?rs[1].data[0].used:0));drawLeft()}
  drawSummary();
}
function drawLeft(){if(planOf()==='ai'&&ai.left!==null)$('[data-left]',ai.el).textContent=ai.left+' of '+ASK_LIMIT+' questions left this month'}
function drawSummary(){
  var el=ai.el,k=ymd(ai.week),x=ai.saved[k],now=k===ymd(startOfWeek(new Date())),any=shiftsIn(ai.week).length;
  $$('[data-week]',el).forEach(function(b){var on=(b.getAttribute('data-week')==='this')===now;b.className=(on?'primary':'secondary')+' small';b.setAttribute('aria-pressed',on)});
  $('[data-sum]',el).innerHTML=x?rich(x.summary)+'<p class="form-note">Written '+esc(fmtDateTime(x.created_at))+'</p>':'<p class="team-empty">'+(any?'No summary yet for '+esc(weekLabel(ai.week))+'.':S.historyError?'Recent shifts could not be loaded, so this week cannot be shown yet.':'No shifts in the week of '+esc(weekLabel(ai.week))+'.')+'</p>';
  var w=$('[data-write]',el);w.hidden=!any;w.disabled=!!ai.writing;w.textContent=ai.writing?'Writing…':x?'Write it again':'Write summary';
}
async function writeSummary(){
  var me=ai,mon=ai.week,k=ymd(mon),m=$('[data-sum-msg]',ai.el);if(me.writing)return;
  me.writing=true;m.textContent='';m.classList.remove('error');drawSummary();
  try{me.saved[k]=demo?{summary:DEMO_SUMMARY,created_at:new Date().toISOString()}:await aiPost('summary',{week_start:k,data:summaryFacts(mon)})}
  catch(e){m.textContent=errText(e);m.classList.add('error')}
  me.writing=false;if(me===ai)drawSummary();
}
function drawChat(){
  var el=ai.el,log=$('.team-ai-log',el),n=ai.chat.length;
  log.hidden=!n;$('.team-ai-ideas',el).hidden=!!n;$('[data-newchat]',el).hidden=!n;
  log.innerHTML=ai.chat.map(function(c){return '<div class="team-ai-msg is-'+c.role+'"><span class="sr-only">'+(c.role==='user'?'You':'Assistant')+': </span>'+(c.role==='user'?'<p>'+esc(c.content)+'</p>':rich(c.content))+'</div>'}).join('')+(ai.busy?'<div class="team-ai-msg is-assistant is-wait"><p>Thinking…</p></div>':'');
  var last=log.lastElementChild;if(last)log.scrollTop=ai.busy?log.scrollHeight:Math.max(0,last.offsetTop-70);
}
async function ask(q){
  var me=ai,f=$('.team-ai-form',me.el),m=$('[data-ask-msg]',me.el),btn=$('button',f);q=String(q||'').trim();
  m.textContent='';m.classList.remove('error');
  if(me.busy)return;if(!q){m.textContent='Type a question first.';return}
  me.busy=true;btn.disabled=true;me.chat.push({role:'user',content:q});f.q.value='';drawChat();
  try{
    var r=demo?await new Promise(function(ok){setTimeout(function(){ok({answer:DEMO_ANSWER,left:Math.max(0,me.left-1)})},400)}):await aiPost('ask',{messages:me.chat,data:askFacts()});
    me.chat.push({role:'assistant',content:r.answer});me.left=r.left;
  }catch(e){me.chat.pop();if(!f.q.value)f.q.value=q;m.textContent=errText(e);m.classList.add('error');if(typeof e.left==='number')me.left=e.left}
  me.busy=false;btn.disabled=false;if(me!==ai)return;drawChat();drawLeft();
}
var DEMO_SUMMARY='- The team worked **168.4 hours**, with 4.0 hours of overtime and $3,071.20 estimated gross pay.\n- **Sam Ortiz** worked 44.0 hours, 4.0 of them overtime.\n- Check **Chris Walker**: a 17.4 hour shift on Wednesday looks like a missed clock-out.\n- **23 shifts** still need approval before payroll.';
var DEMO_ANSWER='**Sam Ortiz** is the closest, with 31.5 of 40 hours so far this week.\n\n- Jordan Lee: 26.0 hours\n- Priya Shah: 24.5 hours\n\nIf Sam works a normal day tomorrow, he will be at about 41 hours, so 1 hour would be overtime.';
// The assistant keeps its own element, so the dashboard's refresh does not wipe a chat or a half-typed question.
function mountAi(){
  var slot=$('[data-ai-slot]',app);if(!slot)return;
  if(!ai||ai.key!==S.team.id+planOf()+ymd(startOfWeek(new Date())))buildAi();
  var log=$('.team-ai-log',ai.el),top=ai.top||0;slot.replaceWith(ai.el);
  if(log){log.scrollTop=top;log.onscroll=function(){ai.top=log.scrollTop}}
  if(planOf()!=='free')drawSummary();
}

/* ---------- screenshots and photos on shifts ---------- */
// Redraws the picture as a JPEG. This shrinks it and drops camera and location details.
async function toJpeg(file){
  var url=URL.createObjectURL(file),img=new Image();
  try{
    img.src=url;
    try{await img.decode()}catch(e){throw new Error('That file could not be opened as an image. Try a JPG or PNG.')}
    var k=Math.min(1,2000/Math.max(img.naturalWidth,img.naturalHeight)),c=document.createElement('canvas');
    c.width=Math.max(1,Math.round(img.naturalWidth*k));c.height=Math.max(1,Math.round(img.naturalHeight*k));
    var x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);x.drawImage(img,0,0,c.width,c.height);
    for(var q of [.85,.7,.5]){var b=await new Promise(function(r){c.toBlob(r,'image/jpeg',q)});if(b&&b.size<=3000000)return b}
    throw new Error('That image is too large. Try a smaller one.');
  }finally{URL.revokeObjectURL(url)}
}
function imagesDialog(s){
  var asEmp=S.view==='employee'||demo==='employee',m=S.memberships[0],me=user?user.id:'demo-emp',changed=false,busy=false,closed=false,note='',bad=false;
  var canAdd=asEmp?!!(m&&m.images_enabled&&m.active&&!s.approved):planOf()!=='free';
  var d=dialog('');
  d.onclose=function(){closed=true;d.onclose=null;d.onpaste=null;d.innerHTML='';refresh()};
  function refresh(){if(changed){changed=false;reload(true)}}
  // An upload can finish after this window was closed. The same <dialog> may then show another form, so leave
  // that alone and update the page once it is closed.
  function finish(){
    busy=false;if(!closed)return draw();
    if(bad)flash(note,true);
    var o=document.querySelector('dialog[open]');if(o)o.addEventListener('close',refresh,{once:true});else refresh();
  }
  function say(t,b){note=t||'';bad=!!b;if(closed)return;var el=$('.acct-msg',d);if(el){el.textContent=note;el.classList.toggle('error',bad)}}
  async function draw(){
    var list=imagesOf(s.id),full=list.length>=IMG_MAX;
    d.innerHTML='<h2>Shift images</h2><p class="form-note">'+esc((asEmp?'':empName(s.employee_id)+' · ')+fmtDate(s.clock_in)+', '+fmtTime(s.clock_in)+(s.clock_out?' to '+fmtTime(s.clock_out):''))+'</p>'+
      '<div class="team-images">'+list.map(function(i){
        var mine=i.uploaded_by===me,del=asEmp?mine&&!s.approved:true;
        return '<figure data-img="'+esc(i.id)+'"><button type="button" class="team-image" data-zoom aria-label="Show larger image"><span class="form-note">Loading…</span></button><figcaption><span>'+(mine?'You':asEmp?'Manager':i.uploaded_by===S.team.owner_id?'Manager':'Employee')+', '+esc(fmtDateTime(i.created_at))+'</span>'+(del?'<button class="link-btn" type="button" data-remove>Remove</button>':'')+'</figcaption></figure>'}).join('')+'</div>'+
      (list.length?'':'<p class="team-empty">No images on this shift yet.</p>')+
      (canAdd?'<div class="actions"><label class="primary team-file'+(full?' is-off':'')+'">Add image<input type="file" accept="image/*" multiple'+(full?' disabled':'')+'></label><button class="secondary" type="button" data-close>Done</button></div><p class="form-note">Up to '+IMG_MAX+' per shift. You can also paste a screenshot here. Leave out passwords and private customer details. Images are deleted after 90 days.</p>':
        '<div class="actions"><button class="secondary" type="button" data-close>Done</button></div>'+(asEmp&&s.approved?'<p class="form-note">This shift is approved, so its images can no longer be changed.</p>':''))+
      '<p class="acct-msg'+(bad?' error':'')+'" role="status" aria-live="polite">'+esc(note)+'</p>';
    $('[data-close]',d).onclick=function(){d.close()};
    var fi=$('input[type=file]',d);if(fi)fi.onchange=function(){add(Array.prototype.slice.call(fi.files))};
    $$('[data-zoom]',d).forEach(function(b){b.onclick=function(){b.parentNode.classList.toggle('is-large')}});
    $$('[data-remove]',d).forEach(function(b){b.onclick=function(){remove(b.closest('figure').getAttribute('data-img'))}});
    if(!list.length)return;
    var urls={};
    if(demo)list.forEach(function(i){urls[i.path]=i.url||'../og-image.png'});
    else{var r=await C.storage.from(IMG_BUCKET).createSignedUrls(list.map(function(i){return i.path}),600);(r.data||[]).forEach(function(u){if(!u.error)urls[u.path]=u.signedUrl})}
    list.forEach(function(i){var b=$('figure[data-img="'+i.id+'"] .team-image',d);if(!b)return;var u=urls[i.path];
      function gone(){b.innerHTML='<span class="form-note">Not available. The upload may not have finished.</span>'}
      if(!u)return gone();var im=new Image();im.alt='Image attached to this shift';im.onerror=gone;im.src=u;b.replaceChildren(im)});
  }
  async function add(files){
    if(busy||!files.length)return;busy=true;var done=0;
    try{
      for(var f of files){
        if(imagesOf(s.id).length>=IMG_MAX)throw new Error('A shift can have up to '+IMG_MAX+' images.');
        say('Uploading'+(files.length>1?' '+(done+1)+' of '+files.length:'')+'…');
        var blob=await toJpeg(f);
        if(demo){S.images.push({id:'img'+Date.now(),shift_id:s.id,uploaded_by:me,path:'demo'+Date.now(),url:URL.createObjectURL(blob),created_at:new Date().toISOString()});done++;continue}
        var r=await C.rpc('add_shift_image',{p_shift_id:s.id});if(r.error)throw r.error;
        var u;try{u=await C.storage.from(IMG_BUCKET).upload(r.data.path,blob,{contentType:'image/jpeg',upsert:false})}catch(e){u={error:e}}
        // Give the reserved place back. If that fails too, show why the upload failed; the hourly cleanup frees the place.
        if(u.error){try{await C.rpc('remove_shift_image',{p_image_id:r.data.id})}catch(e){}throw u.error}
        S.images.push({id:r.data.id,shift_id:s.id,uploaded_by:me,path:r.data.path,created_at:new Date().toISOString()});changed=true;done++;
      }
      note=done===1?'Image added.':done+' images added.';bad=false;
    }catch(err){note=errText(err);bad=true}
    finish();
  }
  async function remove(id){
    if(busy||!confirm('Remove this image? This cannot be undone.'))return;busy=true;
    try{if(!demo){var r=await C.rpc('remove_shift_image',{p_image_id:id});if(r.error)throw r.error;changed=true}
      S.images=S.images.filter(function(i){return i.id!==id});note='Image removed.';bad=false;
    }catch(err){note=errText(err);bad=true}
    finish();
  }
  if(canAdd)d.onpaste=function(e){var f=Array.prototype.slice.call(e.clipboardData&&e.clipboardData.files||[]).filter(function(x){return /^image\//.test(x.type)});if(f.length){e.preventDefault();add(f)}};
  draw();
}

/* ---------- CSV ---------- */
function csvCell(v){v=String(v==null?'':v);if(/^[=+\-@\t\r]/.test(v))v="'"+v;return /[",\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v}
function exportCsv(){
  var p=payroll(S.team,S.employees,S.shifts),lines=[];
  lines.push(['Team',S.team.name]);lines.push(['Period',ymd(S.from)+' to '+ymd(S.to)]);lines.push(['Note','Gross pay before taxes and deductions. Weekly overtime over '+p.thr+' h at '+p.mult+'x.']);lines.push([]);
  lines.push(['Employee','Shifts','Regular hours','Overtime hours','Total hours','Hourly rate','Estimated gross pay']);
  p.rows.forEach(function(r){lines.push([r.emp.display_name,r.shifts,hrs(r.reg),hrs(r.ot),hrs(r.total),r.rate.toFixed(2),r.gross.toFixed(2)])});
  lines.push(['Total','',hrs(p.sum.reg),hrs(p.sum.ot),hrs(p.sum.total),'',p.sum.gross.toFixed(2)]);lines.push([]);
  lines.push(['Employee','Date','Clock in','Clock out','Break minutes','Paid hours','Approved','Source','Note']);
  S.shifts.slice().sort(function(a,b){return empName(a.employee_id).localeCompare(empName(b.employee_id))||new Date(a.clock_in)-new Date(b.clock_in)}).forEach(function(s){
    lines.push([empName(s.employee_id),ymd(new Date(s.clock_in)),new Date(s.clock_in).toLocaleString('en-US'),s.clock_out?new Date(s.clock_out).toLocaleString('en-US'):'Open',s.break_minutes||0,s.clock_out?hrs(shiftHours(s)):'',s.approved?'Yes':'No',s.source,s.note||'']);
  });
  saveCsv(lines,'payroll-'+S.team.name.replace(/[^a-z0-9]+/gi,'-').toLowerCase()+'-'+ymd(S.from)+'-to-'+ymd(S.to)+'.csv');
}
function saveCsv(lines,name){
  var csv=lines.map(function(r){return r.map(csvCell).join(',')}).join('\r\n');
  var a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
  a.download=name;
  document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},500);
}
async function copyText(t){try{await navigator.clipboard.writeText(t);flash('Copied.')}catch(e){flash('Copy failed. Select the text and copy it manually.',true)}}

/* ---------- billing (Stripe Checkout + Billing Portal via the TimePuncher Worker) ---------- */
function dialogMsg(t,bad){var m=$('#pro-dialog-msg');if(m){m.textContent=t||'';m.classList.toggle('error',!!bad)}}
async function openBilling(btn,kind,tier){
  if(demo){var pd=$('#pro-dialog');if(pd&&!pd.open)pd.showModal();dialogMsg('Preview mode: on the live site this opens secure Stripe '+(kind==='portal'?'billing management':'checkout')+'. Nothing is charged here.');return}
  if(!S.team||!C)return;
  var label=btn.textContent;btn.disabled=true;btn.textContent=kind==='portal'?'Opening billing…':'Opening checkout…';
  try{
    var gs=await C.auth.getSession(),tok=gs&&gs.data&&gs.data.session&&gs.data.session.access_token;
    if(!tok)throw new Error('Please sign in again to manage billing.');
    var body=kind==='portal'?{team_id:S.team.id}:{team_id:S.team.id,tier:tier};
    var res=await fetch('/api/billing/'+kind,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify(body)});
    var data=null;try{data=await res.json()}catch(e){}
    if(!res.ok||!data||!data.url)throw new Error((data&&data.error)||'Billing is unavailable right now. Try again later.');
    location.assign(data.url);
  }catch(err){
    btn.disabled=false;btn.textContent=label;
    var msg=/Failed to fetch|NetworkError/i.test(err.message||'')?'You appear to be offline. Try again when you are connected.':err.message;
    var d=$('#pro-dialog');if(d&&d.open)dialogMsg(msg,true);else flash(msg,true);
  }
}

/* ---------- schedules, shift swaps, GPS at clock-in and pay runs ---------- */
var SCHED_COLS='id,employee_id,starts_at,ends_at,break_minutes,note';
var REQ_COLS='id,status,note,schedule_id,from_employee_id,to_employee_id,created_at,shift:team_schedule!team_shift_requests_schedule_fk(id,starts_at,ends_at),swap:team_schedule!team_shift_requests_swap_fk(id,starts_at,ends_at)';
var PAY_METHODS=[['','Not paid yet'],['cash','Paid in cash'],['check','Paid by check'],['direct_deposit','Paid by direct deposit'],['other','Paid another way']];
function paidPlan(){return planOf()!=='free'}
function gpsOn(){return !!(S.team&&S.team.gps_enabled&&paidPlan())}
async function allRows(make){var out=[];for(var i=0;i<10;i++){var r=await make().range(i*1000,i*1000+999);if(r.error)throw r.error;out=out.concat(r.data||[]);if((r.data||[]).length<1000)break}return out}
// Each part is an extra: if one cannot load, the time clock and payroll totals still work.
async function loadOps(){
  var id=S.team.id,w=S.schedWeek||(S.schedWeek=startOfWeek(new Date())),mon=startOfWeek(new Date()),b=rangeBounds();
  function sched(a,z){return allRows(function(){return C.from('team_schedule').select(SCHED_COLS).eq('team_id',id).gte('starts_at',a.toISOString()).lt('starts_at',z.toISOString()).order('starts_at').order('id')})}
  function soft(p){return p.catch(function(){return null})}
  var rs=await Promise.all([
    soft(sched(addDays(w,-7),addDays(w,7))),soft(sched(addDays(mon,-1),addDays(mon,14))),
    soft(allRows(function(){return C.from('team_shift_requests').select(REQ_COLS).eq('team_id',id).in('status',['open','claimed']).order('created_at').order('id')})),
    gpsOn()?soft(allRows(function(){return C.from('team_punch_locations').select('shift_id,action,lat,lng,accuracy_m').eq('team_id',id).gte('created_at',b.start).lt('created_at',addDays(S.to,2).toISOString()).order('created_at').order('id')})):null,
    soft(allRows(function(){return C.from('team_pay_items').select('*').eq('team_id',id).gte('period_end',ymd(addDays(new Date(),-400))).order('period_end',{ascending:false}).order('employee_name').order('id')}))
  ]);
  S.sched=rs[0];S.nowSched=rs[1]||[];S.requests=rs[2]||[];S.locs=rs[3]||[];S.payItems=rs[4];
}
function dateTimes(a,b){return fmtDate(a)+', '+fmtTime(a)+' to '+fmtTime(b)}
function planHours(s){return Math.max(0,(new Date(s.ends_at)-new Date(s.starts_at))/3600000-(s.break_minutes||0)/60)}
function schedIn(mon){var a=mon.getTime(),b=addDays(mon,7).getTime();return (S.sched||[]).filter(function(s){var t=new Date(s.starts_at).getTime();return t>=a&&t<b})}

function requestsPanel(){
  if(!S.requests.length)return '';
  return '<div class="sched-reqs"><h3>Shift requests</h3><ul class="team-alerts">'+S.requests.filter(function(r){return r.shift}).map(function(r){
    var when=dateTimes(r.shift.starts_at,r.shift.ends_at),to=r.to_employee_id&&esc(empName(r.to_employee_id)),from=r.from_employee_id&&esc(empName(r.from_employee_id)),t;
    if(r.status==='open')t='<strong>'+from+'</strong> wants someone to cover '+esc(when)+'. Nobody has taken it yet.';
    else if(!from)t='<strong>'+to+'</strong> wants the open shift on '+esc(when)+'.';
    else if(r.swap)t='<strong>'+to+'</strong> will work '+from+'\'s shift on '+esc(when)+'. In return, '+from+' will work '+esc(dateTimes(r.swap.starts_at,r.swap.ends_at))+'.';
    else t='<strong>'+to+'</strong> will cover '+from+'\'s shift on '+esc(when)+'.';
    return '<li><p>'+t+(r.note?' <span class="form-note">“'+esc(r.note)+'”</span>':'')+'</p><div class="team-alert-btns">'+(r.status==='claimed'?'<button class="primary small" type="button" data-req-yes="'+esc(r.id)+'">Approve</button>':'')+'<button class="secondary small" type="button" data-req-no="'+esc(r.id)+'">Decline</button></div></li>'}).join('')+'</ul></div>';
}
function schedulePanel(){
  var w=S.schedWeek||(S.schedWeek=startOfWeek(new Date())),now=ymd(w)===ymd(startOfWeek(new Date())),head='<section class="team-panel" id="schedule"><div class="team-panel-head"><h2>Schedule</h2><button class="primary" type="button" data-sched-add="">Schedule a shift</button></div>';
  if(!S.sched)return head+'<p class="team-empty">The schedule could not load. Reload the page to try again.</p></section>';
  var list=schedIn(w),prev=schedIn(addDays(w,-7)),busy={};S.requests.forEach(function(r){busy[r.schedule_id]=1;if(r.swap)busy[r.swap.id]=1});
  var days='';for(var i=0;i<7;i++){(function(d){var k=ymd(d);
    days+='<div class="sched-day'+(k===ymd(new Date())?' is-today':'')+'"><div class="sched-day-head"><h3>'+esc(fmtDate(d))+'</h3><button class="link-btn" type="button" data-sched-add="'+k+'" aria-label="Schedule a shift on '+esc(fmtDate(d))+'">Add</button></div>'+
      list.filter(function(s){return ymd(new Date(s.starts_at))===k}).map(function(s){return '<button type="button" class="sched-chip'+(s.employee_id?'':' is-open')+(busy[s.id]?' is-asked':'')+'" data-sched-edit="'+esc(s.id)+'"><strong>'+(s.employee_id?esc(empName(s.employee_id)):'Open shift')+'</strong><span>'+esc(fmtTime(s.starts_at)+' to '+fmtTime(s.ends_at))+'</span>'+(s.note?'<span class="form-note">'+esc(s.note)+'</span>':'')+(busy[s.id]?'<span class="form-note">Request waiting</span>':'')+'</button>'}).join('')+'</div>'})(addDays(w,i))}
  var by={},total=0,cost=0,thr=num(S.team.overtime_threshold_hours)||40,mult=num(S.team.overtime_multiplier)||1.5;
  list.forEach(function(s){if(s.employee_id)by[s.employee_id]=(by[s.employee_id]||0)+planHours(s)});
  var sums=S.employees.filter(function(e){return by[e.id]}).map(function(e){var h=by[e.id],r=num(e.hourly_rate);total+=h;cost+=Math.min(h,thr)*r+Math.max(0,h-thr)*r*mult;return '<li'+(h>thr?' class="is-over"':'')+'>'+esc(e.display_name)+' <strong>'+hrs(h)+'</strong>'+(h>thr?' (overtime)':'')+'</li>'}).join('');
  return head+requestsPanel()+'<div class="sched-nav"><button class="secondary small" type="button" data-sched-week="-7" aria-label="Previous week">←</button><strong>'+esc(weekLabel(w))+'</strong><button class="secondary small" type="button" data-sched-week="7" aria-label="Next week">→</button>'+(now?'':'<button class="secondary small" type="button" data-sched-week="0">This week</button>')+(prev.length?'<button class="secondary small" type="button" data-sched-copy>Copy last week</button>':'')+'</div>'+
    '<div class="sched-week">'+days+'</div>'+(sums?'<p class="form-note">Planned hours: '+hrs(total)+', about '+money(cost)+' before taxes.</p><ul class="sched-sums">'+sums+'</ul>':'')+
    '<p class="form-note">Employees see their shifts when they sign in on their phone. They can ask a teammate to cover or swap, and you approve it here.</p></section>';
}
function schedDialog(s,day){
  var isNew=!s,ds=s?new Date(s.starts_at):day?parseYmd(day):new Date(),names=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  function hm(t){var x=new Date(t);return pad(x.getHours())+':'+pad(x.getMinutes())}
  var opts='<option value="">Open shift (anyone can ask for it)</option>'+S.employees.filter(function(e){return e.active||(s&&e.id===s.employee_id)}).map(function(e){return '<option value="'+esc(e.id)+'"'+(s&&s.employee_id===e.id?' selected':'')+'>'+esc(e.display_name)+'</option>'}).join('');
  var d=dialog('<h2>'+(isNew?'Schedule a shift':'Edit planned shift')+'</h2><form id="sched-form"><label class="field"><span>Who</span><select name="emp">'+opts+'</select></label>'+
    '<label class="field"><span>Date</span><input type="date" name="day" required value="'+ymd(ds)+'"></label>'+
    '<div class="sched-two"><label class="field"><span>Start</span><input type="time" name="a" required value="'+(s?hm(s.starts_at):'09:00')+'"></label><label class="field"><span>End</span><input type="time" name="b" required value="'+(s?hm(s.ends_at):'17:00')+'"></label></div>'+
    '<label class="field"><span>Unpaid break (minutes)</span><input type="number" name="brk" min="0" max="480" step="1" value="'+(s?s.break_minutes:30)+'"></label>'+
    '<label class="field"><span>Note (optional)</span><input name="note" maxlength="200" value="'+esc(s&&s.note||'')+'" placeholder="e.g. Front desk"></label>'+
    (isNew?'<fieldset class="sched-repeat"><legend>Also add on these days that week</legend>'+names.map(function(n,i){return '<label><input type="checkbox" name="rep" value="'+i+'">'+n+'</label>'}).join('')+'</fieldset>':'')+
    '<p class="form-note">If the end is earlier than the start, the shift ends the next day.</p><div class="actions"><button class="primary" type="submit">Save</button>'+(isNew?'':'<button class="secondary danger" type="button" data-del>Delete</button>')+'<button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  var f=$('#sched-form',d),m=$('.acct-msg',f);if(isNew&&S.employees.filter(function(e){return e.active}).length)f.emp.selectedIndex=1;
  $('[data-close]',d).onclick=function(){d.close()};
  var del=$('[data-del]',d);if(del)del.onclick=async function(){if(!confirm('Delete this planned shift?'))return;if(demo){S.sched=S.sched.filter(function(x){return x.id!==s.id});d.close();return render()}
    var r=await C.from('team_schedule').delete().eq('id',s.id);if(r.error){m.textContent=errText(r.error);return}d.close();await reload(true);flash('Planned shift deleted.')};
  f.onsubmit=async function(e){e.preventDefault();m.classList.remove('error');m.textContent='';
    var base=parseYmd(f.day.value);if(!base||!f.a.value||!f.b.value){m.textContent='Enter a date, a start and an end.';return}
    if(f.a.value===f.b.value){m.textContent='The end must be different from the start.';return}
    var days=[base];if(isNew)$$('[name=rep]:checked',f).forEach(function(c){var x=addDays(startOfWeek(base),+c.value);if(ymd(x)!==ymd(base))days.push(x)});
    var rows=days.map(function(x){var p=f.a.value.split(':'),q=f.b.value.split(':'),a=new Date(x.getFullYear(),x.getMonth(),x.getDate(),+p[0],+p[1]),b=new Date(x.getFullYear(),x.getMonth(),x.getDate(),+q[0],+q[1]);if(b<=a)b.setDate(b.getDate()+1);
      return {employee_id:f.emp.value||null,starts_at:a.toISOString(),ends_at:b.toISOString(),break_minutes:Math.min(480,Math.max(0,parseInt(f.brk.value,10)||0)),note:f.note.value.trim()||null}});
    if(rows.some(function(r){return planHours(r)<=0})){m.textContent='The break is longer than the shift.';m.classList.add('error');return}
    var hit=f.emp.value&&(S.sched||[]).concat(S.nowSched).filter(function(x){return x.employee_id===f.emp.value&&!(s&&x.id===s.id)&&rows.some(function(r){return x.starts_at&&new Date(x.starts_at)<new Date(r.ends_at)&&new Date(x.ends_at)>new Date(r.starts_at)})})[0];
    if(hit&&!confirm(empName(f.emp.value)+' already has a shift on '+dateTimes(hit.starts_at,hit.ends_at)+'. Save anyway?'))return;
    if(demo){if(isNew)rows.forEach(function(r,i){r.id='n'+Date.now()+i;S.sched.push(r)});else Object.assign(s,rows[0]);S.schedWeek=startOfWeek(base);d.close();return render()}
    m.textContent='Saving…';
    var r=isNew?await C.from('team_schedule').insert(rows.map(function(x){x.team_id=S.team.id;return x})):await C.from('team_schedule').update(rows[0]).eq('id',s.id);
    if(r.error){m.textContent=errText(r.error);m.classList.add('error');return}
    S.schedWeek=startOfWeek(base);d.close();await reload(true);flash(rows.length>1?rows.length+' shifts scheduled.':'Schedule saved.');
  };
}
async function copyWeek(){
  var w=S.schedWeek,have={},ok={};S.employees.forEach(function(e){if(e.active)ok[e.id]=1});
  schedIn(w).forEach(function(s){have[(s.employee_id||'')+new Date(s.starts_at).getTime()]=1});
  var rows=schedIn(addDays(w,-7)).filter(function(s){return !s.employee_id||ok[s.employee_id]}).map(function(s){return {team_id:S.team.id,employee_id:s.employee_id,starts_at:addDays(new Date(s.starts_at),7).toISOString(),ends_at:addDays(new Date(s.ends_at),7).toISOString(),break_minutes:s.break_minutes,note:s.note}}).filter(function(r){return !have[(r.employee_id||'')+new Date(r.starts_at).getTime()]});
  if(!rows.length)return flash('Last week\'s shifts are already here.');
  if(!confirm('Copy '+rows.length+' shift'+(rows.length===1?'':'s')+' from last week into '+weekLabel(w)+'?'))return;
  if(demo){rows.forEach(function(r,i){r.id='c'+Date.now()+i;S.sched.push(r)});return render()}
  var r=await C.from('team_schedule').insert(rows);if(r.error)throw r.error;await reload(true);flash(rows.length+' shift'+(rows.length===1?'':'s')+' copied.');
}
function schedFacts(){
  var now=Date.now(),l=S.nowSched.filter(function(s){return new Date(s.ends_at)>now-86400000});if(!l.length)return '';
  var out='Work schedule from today to the end of next week:';
  l.some(function(s){var t='\n- '+(s.employee_id?plain(empName(s.employee_id)):'Open shift, nobody assigned')+', '+dateTimes(s.starts_at,s.ends_at);if(out.length+t.length>5000){out+='\n(more shifts left out)';return true}out+=t;return false});
  return out;
}

/* GPS */
function meters(a,b,c,d){var r=Math.PI/180,x=Math.sin((c-a)*r/2),y=Math.sin((d-b)*r/2);return 12742000*Math.asin(Math.min(1,Math.sqrt(x*x+Math.cos(a*r)*Math.cos(c*r)*y*y)))}
function farText(m){var ft=m*3.28084;return ft<1000?Math.round(ft/10)*10+' ft away':(m/1609.344).toFixed(1)+' mi away'}
function locHtml(l){
  var t='On map',far=false;
  if(S.team.work_lat!=null&&S.team.work_lng!=null){var m=meters(S.team.work_lat,S.team.work_lng,l.lat,l.lng);far=m>S.team.work_radius_m+Math.min(l.accuracy_m||0,200);t=far?farText(m):'At work'}
  return '<a class="'+(far?'loc-far':'')+'" href="https://www.google.com/maps?q='+encodeURIComponent(l.lat+','+l.lng)+'" target="_blank" rel="noopener noreferrer">'+esc(t)+'</a>';
}
function locCell(s){
  function one(a,n){var l=S.locs.filter(function(x){return x.shift_id===s.id&&x.action===a})[0];return l?n+': '+locHtml(l):''}
  var a=[one('clock_in','In'),one('clock_out','Out')].filter(Boolean);
  return a.length?a.join('<br>'):s.source==='kiosk'?'Kiosk':s.source==='manager'?'Added by you':'None';
}
function gpsSettings(){
  var t=S.team;
  if(!paidPlan())return '<details class="team-settings"><summary>GPS at clock-in</summary><p class="form-note">See where employees are when they clock in or out on their phones. It comes with Team Pro. <button class="link-btn" type="button" data-act="pro">See Team Pro</button></p></details>';
  return '<details class="team-settings"'+(S.gpsOpen?' open':'')+' data-gps><summary>GPS at clock-in'+(t.gps_enabled?' (on)':' (off)')+'</summary><form id="gps-form"><label class="gps-check"><input type="checkbox" name="on"'+(t.gps_enabled?' checked':'')+'> Ask for location when employees clock in or out on their own phone</label>'+
    '<div class="team-form-row"><label class="field"><span>Work location (latitude, longitude)</span><input name="loc" autocomplete="off" placeholder="33.4484, -112.0740" value="'+(t.work_lat!=null&&t.work_lng!=null?esc(t.work_lat+', '+t.work_lng):'')+'"></label>'+
    '<label class="field"><span>Counts as "At work" within</span><select name="rad">'+[[75,'250 feet'],[150,'500 feet'],[300,'1,000 feet'],[800,'Half a mile']].map(function(o){return '<option value="'+o[0]+'"'+(o[0]===t.work_radius_m?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select></label></div>'+
    '<div class="actions"><button class="primary" type="submit">Save GPS settings</button><button class="secondary" type="button" data-gps-here>Use where I am now</button></div><p class="acct-msg" role="status"></p>'+
    '<p class="form-note">Location is saved only at the moment someone clocks in or out, never in between, and is deleted after 90 days. If an employee says no, they can still clock in, and you see "None". Tell your team before you turn this on. Some states have rules about tracking employees.</p></form></details>';
}
function getPos(){
  return new Promise(function(ok){
    if(!navigator.geolocation)return ok(null);
    var t=setTimeout(function(){ok(null)},30000);
    navigator.geolocation.getCurrentPosition(function(p){clearTimeout(t);ok(p.coords)},function(){clearTimeout(t);ok(null)},{enableHighAccuracy:true,timeout:12000,maximumAge:60000});
  });
}

/* pay runs */
function payPeriod(x){var o={month:'short',day:'numeric'};return parseYmd(x.period_start).toLocaleDateString('en-US',o)+' to '+parseYmd(x.period_end).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}
function dayLabel(k){return parseYmd(k).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}
function payRuns(){
  var by={},out=[];(S.payItems||[]).forEach(function(i){var r=by[i.pay_run_id];if(!r){r=by[i.pay_run_id]={id:i.pay_run_id,period_start:i.period_start,period_end:i.period_end,pay_date:i.pay_date,items:[],gross:0,net:0};out.push(r)}r.items.push(i);r.gross+=num(i.gross);r.net+=num(i.net)});
  return out;
}
function payPanel(){
  var head='<section class="team-panel" id="pay-runs"><div class="team-panel-head"><h2>Pay runs</h2></div>';
  if(!paidPlan()&&!(S.payItems||[]).length)return head+'<p class="team-empty">Save each payday, print pay stubs and let employees see their own. It comes with Team Pro. <button class="link-btn" type="button" data-act="pro">See Team Pro</button></p></section>';
  if(!S.payItems)return head+'<p class="team-empty">Pay runs could not load. Reload the page to try again.</p></section>';
  var runs=payRuns();
  return head+(runs.length?runs.map(function(r){var left=r.items.filter(function(i){return !i.paid_method}).length;
    return '<details class="pay-run" data-run="'+esc(r.id)+'"'+(S.openRun===r.id?' open':'')+'><summary><strong>'+esc(payPeriod(r))+'</strong><span>'+money(r.net)+' to pay, '+(left?left+' not paid yet':'all paid')+'</span></summary><p class="form-note">Payday '+esc(dayLabel(r.pay_date))+'. Total before taxes '+money(r.gross)+'.</p>'+
      '<div class="pay-items">'+r.items.map(function(i){return '<div class="pay-item"><div><strong>'+esc(i.employee_name)+'</strong><span class="form-note">'+hrs(num(i.regular_hours)+num(i.overtime_hours))+' hours, '+money(num(i.gross))+' before taxes</span></div><strong>'+money(num(i.net))+'</strong><select data-paid-item="'+esc(i.id)+'" aria-label="Payment status for '+esc(i.employee_name)+'">'+PAY_METHODS.map(function(m){return '<option value="'+m[0]+'"'+((i.paid_method||'')===m[0]?' selected':'')+'>'+m[1]+'</option>'}).join('')+'</select><button class="secondary small" type="button" data-stub="'+esc(i.id)+'">Pay stub</button></div>'}).join('')+'</div>'+
      '<div class="actions"><button class="secondary small" type="button" data-run-csv="'+esc(r.id)+'">Download CSV</button><button class="secondary small" type="button" data-run-print="'+esc(r.id)+'">Print all pay stubs</button><button class="secondary small danger" type="button" data-run-del="'+esc(r.id)+'">Delete</button></div></details>'}).join(''):'<p class="team-empty">No pay runs yet. Pick a pay period above, then choose Run payroll.</p>')+
    '<p class="form-note">Pay runs keep the record and make the pay stubs. TimePuncher does not send money, work out taxes or file tax forms.</p></section>';
}
function payDialog(){
  if(!paidPlan()){var pd=$('#pro-dialog');if(pd)pd.showModal();return}
  var p=payroll(S.team,S.employees,S.shifts),todo=unapproved(S.shifts),open=S.shifts.filter(function(s){return !s.clock_out}).length,warn=[];
  if(S.to>=new Date(new Date().toDateString()))warn.push('This pay period is not over yet. Choose "Last week" for a finished one.');
  if(open)warn.push(open+' shift'+(open===1?' is':'s are')+' still open and not counted.');
  if(S.from.getDay()!==1||S.to.getDay()!==0)warn.push('Overtime is counted Monday to Sunday. These dates cut a week, so check overtime yourself.');
  var rows=p.rows;
  var d=dialog('<h2>Run payroll</h2><p class="form-note">'+esc(dayLabel(ymd(S.from))+' to '+dayLabel(ymd(S.to)))+'</p>'+warn.map(function(w){return '<p class="notice">'+esc(w)+'</p>'}).join('')+
    (todo?'<p>'+todo+' shift'+(todo===1?' needs':'s need')+' your approval first.</p><div class="actions"><button class="primary" type="button" data-approve-all>Approve '+(todo===1?'it':'all '+todo)+'</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p>':
    !rows.length?'<p>Nobody has hours in this period.</p><div class="actions"><button class="secondary" type="button" data-close>Close</button></div>':
    '<form id="pay-form"><label class="field"><span>Payday</span><input type="date" name="pay" required value="'+ymd(new Date())+'"></label><p class="form-note">Enter the tax amounts from your accountant or tax tables. TimePuncher does not work them out.</p>'+
      rows.map(function(r){return '<fieldset class="pay-row" data-emp="'+esc(r.emp.id)+'"><legend>'+esc(r.emp.display_name)+'</legend><p class="form-note">'+hrs(r.reg)+' regular'+(r.ot?' and '+hrs(r.ot)+' overtime':'')+' hours at '+money(r.rate)+' = '+money(r.gross)+'</p><div class="pay-inputs">'+[['extra','Tips or bonus'],['taxes','Taxes'],['deductions','Other deductions']].map(function(x){return '<label class="field"><span>'+x[1]+'</span><input type="number" name="'+x[0]+'" min="0" step="0.01" inputmode="decimal" placeholder="0.00"></label>'}).join('')+'</div><p class="pay-net">To pay <strong></strong></p></fieldset>'}).join('')+
      '<p class="pay-net pay-total">Total to pay <strong></strong></p><div class="actions"><button class="primary" type="submit">Save pay run</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>'));
  $$('[data-close]',d).forEach(function(b){b.onclick=function(){d.close()}});
  var aa=$('[data-approve-all]',d);if(aa)aa.onclick=async function(){aa.disabled=true;
    if(demo)S.shifts.forEach(function(s){if(s.clock_out)s.approved=true});
    else{var b=rangeBounds(),r=await C.from('team_shifts').update({approved:true}).eq('team_id',S.team.id).eq('approved',false).not('clock_out','is',null).gte('clock_in',b.start).lt('clock_in',b.end);if(r.error){$('.acct-msg',d).textContent=errText(r.error);aa.disabled=false;return}S.historyAt=0;await reload(true)}
    if(demo)render();payDialog()};
  var f=$('#pay-form',d);if(!f)return;
  function read(){var sum=0,bad=false,items=$$('.pay-row',f).map(function(el,n){var r=rows[n],v=function(k){return Math.max(0,num($('[name='+k+']',el).value))},pay=Math.round(r.gross*100)/100,net=pay+v('extra')-v('taxes')-v('deductions');
      $('.pay-net strong',el).textContent=money(net);el.classList.toggle('is-bad',net<-0.004);if(net<-0.004)bad=true;sum+=net;
      return {employee_id:r.emp.id,regular_hours:r.reg.toFixed(4),overtime_hours:r.ot.toFixed(4),rate:r.rate,extra:v('extra'),taxes:v('taxes'),deductions:v('deductions'),any:r.total>0||v('extra')>0}});
    $('.pay-total strong',f).textContent=money(sum);return {items:items.filter(function(i){return i.any}),bad:bad}}
  f.oninput=read;read();
  f.onsubmit=async function(e){e.preventDefault();var m=$('.acct-msg',f),x=read(),btn=$('[type=submit]',f);m.classList.remove('error');
    if(x.bad){m.textContent='Taxes and deductions are more than the pay for someone.';m.classList.add('error');return}
    if(demo){d.close();return flash('Preview mode: changes are not saved.')}
    btn.disabled=true;m.textContent='Saving…';
    var r=await C.rpc('save_pay_run',{p_team_id:S.team.id,p_start:ymd(S.from),p_end:ymd(S.to),p_pay_date:f.pay.value,p_items:x.items});
    if(r.error){m.textContent=errText(r.error);m.classList.add('error');btn.disabled=false;return}
    S.openRun=r.data.id;d.close();await reload(true);flash('Pay run saved. Pay stubs are ready below.');var el=$('#pay-runs');if(el)el.scrollIntoView({behavior:'smooth'});
  };
}
function stubHtml(i,team){
  var reg=num(i.regular_hours),ot=num(i.overtime_hours),rate=num(i.rate),mult=num(i.overtime_multiplier),pay=num(i.hours_pay),otPay=Math.round(ot*rate*mult*100)/100;
  function row(a,b,c,v){return '<tr><td>'+esc(a)+'</td><td class="r">'+esc(b)+'</td><td class="r">'+esc(c)+'</td><td class="r">'+money(v)+'</td></tr>'}
  return '<div class="stub"><h3>'+esc(team)+'</h3><p><strong>'+esc(i.employee_name)+'</strong></p><p>Pay period: '+esc(payPeriod(i))+'</p><p>Payday: '+esc(dayLabel(i.pay_date))+'</p><table class="data-table"><thead><tr><th>Item</th><th class="r">Hours</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead><tbody>'+
    row('Regular pay',hrs(reg),money(rate),pay-otPay)+(ot?row('Overtime pay',hrs(ot),money(rate*mult),otPay):'')+(num(i.extra)?row('Tips or bonus','','',num(i.extra)):'')+
    '<tr class="team-total"><td>Gross pay</td><td></td><td></td><td class="r">'+money(num(i.gross))+'</td></tr>'+(num(i.taxes)?row('Taxes','','',-num(i.taxes)):'')+(num(i.deductions)?row('Other deductions','','',-num(i.deductions)):'')+
    '<tr class="team-total"><td>Net pay</td><td></td><td></td><td class="r">'+money(num(i.net))+'</td></tr></tbody></table></div>';
}
function printStubs(list,team){
  var el=document.getElementById('tp-print');if(!el){el=document.createElement('div');el.id='tp-print';document.body.appendChild(el)}
  el.innerHTML=list.map(function(i){return stubHtml(i,team)}).join('');document.body.classList.add('tp-printing');
  function done(){document.body.classList.remove('tp-printing');window.removeEventListener('afterprint',done)}
  window.addEventListener('afterprint',done);window.print();setTimeout(done,1500);
}
function stubDialog(i,team){
  var d=dialog('<h2>Pay stub</h2>'+stubHtml(i,team)+'<div class="actions"><button class="primary" type="button" data-print>Print or save as PDF</button><button class="secondary" type="button" data-close>Close</button></div>');
  $('[data-print]',d).onclick=function(){printStubs([i],team)};$('[data-close]',d).onclick=function(){d.close()};
}
function runCsv(r){
  var L=[['Team',S.team.name],['Pay period',r.period_start+' to '+r.period_end],['Payday',r.pay_date],[],['Employee','Regular hours','Overtime hours','Hourly rate','Regular and overtime pay','Tips or bonus','Gross pay','Taxes','Other deductions','Net pay','Payment']];
  r.items.forEach(function(i){L.push([i.employee_name,hrs(num(i.regular_hours)),hrs(num(i.overtime_hours)),num(i.rate).toFixed(2),num(i.hours_pay).toFixed(2),num(i.extra).toFixed(2),num(i.gross).toFixed(2),num(i.taxes).toFixed(2),num(i.deductions).toFixed(2),num(i.net).toFixed(2),PAY_METHODS.filter(function(m){return m[0]===(i.paid_method||'')})[0][1]])});
  saveCsv(L,'pay-run-'+S.team.name.replace(/[^a-z0-9]+/gi,'-').toLowerCase()+'-'+r.period_start+'-to-'+r.period_end+'.csv');
}

/* employee side */
function mySchedulePanel(){
  var y=S.my,h='<section class="team-panel"><div class="team-panel-head"><h2>My schedule</h2></div>';
  if(!y)return h+'<p class="team-empty">Your schedule could not load. Reload the page to try again.</p></section>';
  function li(t,b){return '<li><p>'+t+'</p>'+(b?'<div class="team-alert-btns">'+b+'</div>':'')+'</li>'}
  h+=y.decided.map(function(x){return '<p class="notice">'+(x.status==='approved'?(x.mine?esc(x.to_name||'A teammate')+' is taking your shift on '+esc(fmtDate(x.starts_at))+'.':'Approved: you have the shift on '+esc(fmtDate(x.starts_at))+'.'):'Your manager declined the request for '+esc(fmtDate(x.starts_at))+'.')+'</p>'}).join('');
  h+=y.shifts.length?'<ul class="team-alerts">'+y.shifts.map(function(s){var r=s.request,t='<strong>'+esc(fmtDate(s.starts_at))+'</strong> '+esc(fmtTime(s.starts_at)+' to '+fmtTime(s.ends_at))+(s.note?' <span class="form-note">'+esc(s.note)+'</span>':'');
    if(r&&r.status==='open')return li(t+'<br><span class="form-note">You asked for cover. Nobody has taken it yet, so it is still your shift.</span>','<button class="secondary small" type="button" data-req-cancel="'+esc(r.id)+'">Cancel request</button>');
    if(r)return li(t+'<br><span class="form-note">'+esc(r.to_name)+' wants to take it'+(r.swap_starts_at?', and you would work '+esc(dateTimes(r.swap_starts_at,r.swap_ends_at)):'')+'. Waiting for your manager.</span>','<button class="secondary small" type="button" data-req-cancel="'+esc(r.id)+'">Cancel request</button>');
    return li(t,new Date(s.starts_at)>new Date()?'<button class="secondary small" type="button" data-offer="'+esc(s.id)+'">Find cover</button>':'')}).join('')+'</ul>':'<p class="team-empty">No shifts scheduled for you yet.</p>';
  if(y.asked.length)h+='<h3 class="team-subhead">Waiting for your manager</h3><ul class="team-alerts">'+y.asked.map(function(a){return li('You asked for '+(a.from_name?esc(a.from_name)+'\'s shift on ':'the open shift on ')+esc(dateTimes(a.starts_at,a.ends_at))+(a.swap_starts_at?', in return for yours on '+esc(dateTimes(a.swap_starts_at,a.swap_ends_at)):'')+'.','<button class="secondary small" type="button" data-req-cancel="'+esc(a.id)+'">Cancel</button>')}).join('')+'</ul>';
  if(y.available.length)h+='<h3 class="team-subhead">Shifts you can take</h3><ul class="team-alerts">'+y.available.map(function(a){return li('<strong>'+esc(fmtDate(a.starts_at))+'</strong> '+esc(fmtTime(a.starts_at)+' to '+fmtTime(a.ends_at))+(a.from_name?', from '+esc(a.from_name):', open shift')+(a.note?' <span class="form-note">“'+esc(a.note)+'”</span>':''),'<button class="primary small" type="button" data-take="'+esc(a.schedule_id)+'">Take it</button>')}).join('')+'</ul>';
  return h+'<p class="form-note">Your manager approves every change before it counts.</p></section>';
}
function myStubsPanel(){
  if(!(S.myPay||[]).length)return '';
  return '<section class="team-panel"><div class="team-panel-head"><h2>My pay stubs</h2></div><ul class="team-alerts">'+S.myPay.map(function(i){return '<li><p><strong>'+esc(payPeriod(i))+'</strong> '+money(num(i.net))+' net pay</p><div class="team-alert-btns"><button class="secondary small" type="button" data-stub="'+esc(i.id)+'">View</button></div></li>'}).join('')+'</ul></section>';
}
function offerDialog(s){
  var d=dialog('<h2>Find cover</h2><p>'+esc(dateTimes(s.starts_at,s.ends_at))+'</p><form id="offer-form"><label class="field"><span>Note to your team (optional)</span><input name="note" maxlength="200" placeholder="e.g. Can swap for any day next week"></label><p class="form-note">Your teammates and manager will see this. It stays your shift until your manager approves someone else.</p><div class="actions"><button class="primary" type="submit">Ask my team</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  $('[data-close]',d).onclick=function(){d.close()};
  $('#offer-form',d).onsubmit=function(e){e.preventDefault();myRpc(d,'offer_shift',{p_schedule_id:s.id,p_note:e.target.note.value},'Your team can see the request now.')};
}
function takeDialog(a){
  var mine=S.my.shifts.filter(function(s){return !s.request&&new Date(s.starts_at)>new Date()});
  var d=dialog('<h2>Take this shift</h2><p>'+esc(dateTimes(a.starts_at,a.ends_at))+(a.from_name?', from '+esc(a.from_name):'')+'</p><form id="take-form">'+(a.from_name&&mine.length?'<label class="field"><span>Give one of your shifts in return?</span><select name="swap"><option value="">No, just take it</option>'+mine.map(function(s){return '<option value="'+esc(s.id)+'">'+esc(dateTimes(s.starts_at,s.ends_at))+'</option>'}).join('')+'</select></label>':'')+'<p class="form-note">Your manager has to approve it first.</p><div class="actions"><button class="primary" type="submit">Send to my manager</button><button class="secondary" type="button" data-close>Cancel</button></div><p class="acct-msg" role="status"></p></form>');
  $('[data-close]',d).onclick=function(){d.close()};
  $('#take-form',d).onsubmit=function(e){e.preventDefault();myRpc(d,'take_shift',{p_schedule_id:a.schedule_id,p_swap_schedule_id:e.target.swap&&e.target.swap.value||null},'Sent to your manager.')};
}
async function myRpc(d,fn,args,ok){
  if(demo){if(d)d.close();return flash('Preview mode: changes are not saved.')}
  args.p_employee_id=S.memberships[0].employee_id;
  var b=d&&$('[type=submit]',d);if(b)b.disabled=true;
  var r=await C.rpc(fn,args);
  if(r.error){if(!d)throw r.error;var m=$('.acct-msg',d);m.textContent=errText(r.error);m.classList.add('error');b.disabled=false;return}
  if(d)d.close();await reload(true);flash(ok);
}
async function punchHere(b,action){
  var m=S.memberships[0],pos=null,want=m.gps_enabled&&(action==='clock_in'||action==='clock_out');
  if(want){b.textContent='Checking location…';pos=await getPos()}
  var r=want?await C.rpc('employee_punch_located',{p_employee_id:m.employee_id,p_action:action,p_lat:pos?pos.latitude:null,p_lng:pos?pos.longitude:null,p_accuracy:pos?pos.accuracy:null}):await C.rpc('employee_punch',{p_employee_id:m.employee_id,p_action:action});
  if(r.error)throw r.error;
  await reload();flash({clock_in:'Clocked in.',start_break:'Break started.',end_break:'Break ended.',clock_out:'Clocked out.'}[action]+(want?(r.data&&r.data.located?' Location saved.':' No location was saved.'):''));
}

/* Returns true when the button belongs to this section. */
async function opsClick(b){
  function a(n){return b.getAttribute(n)}
  function one(l,id){return (l||[]).filter(function(x){return x.id===id})[0]}
  var v;
  if(b.hasAttribute('data-sched-add')){var w=S.schedWeek,t=new Date(),in7=t>=w&&t<addDays(w,7);schedDialog(null,a('data-sched-add')||ymd(in7?t:w));return true}
  if((v=a('data-sched-edit'))){schedDialog(one(S.sched,v));return true}
  if((v=a('data-sched-week'))!=null){S.schedWeek=v==='0'?startOfWeek(new Date()):addDays(S.schedWeek,+v);if(demo)render();else await reload(true);return true}
  if(b.hasAttribute('data-sched-copy')){await copyWeek();return true}
  if((v=a('data-req-yes')||a('data-req-no'))){
    var yes=b.hasAttribute('data-req-yes');if(demo){flash('Preview mode: changes are not saved.');return true}
    b.disabled=true;var r=await C.rpc('decide_shift_request',{p_request_id:v,p_approve:yes});if(r.error)throw r.error;await reload(true);flash(yes?'Approved. The schedule is updated.':'Declined.');return true}
  if((v=a('data-req-cancel'))){await myRpc(null,'cancel_shift_request',{p_request_id:v},'Request canceled.');return true}
  if((v=a('data-offer'))){offerDialog(one(S.my.shifts,v));return true}
  if((v=a('data-take'))){takeDialog(S.my.available.filter(function(x){return x.schedule_id===v})[0]);return true}
  if(b.hasAttribute('data-gps-here')){
    var f=$('#gps-form'),m=$('.acct-msg',f);m.classList.remove('error');m.textContent='Checking location…';b.disabled=true;var p=await getPos();b.disabled=false;
    if(!p){m.textContent='Your location is not available. Allow location for this site, or type it in.';m.classList.add('error');return true}
    f.loc.value=p.latitude.toFixed(5)+', '+p.longitude.toFixed(5);m.textContent='Found. Choose Save GPS settings to keep it.';return true}
  if(b.hasAttribute('data-run-pay')){payDialog();return true}
  if((v=a('data-stub'))){var emp=S.view==='employee'||demo==='employee',it=one(emp?S.myPay:S.payItems,v);stubDialog(it,emp?S.memberships[0].team_name:S.team.name);return true}
  if((v=a('data-run-csv'))){runCsv(one(payRuns(),v));return true}
  if((v=a('data-run-print'))){printStubs(one(payRuns(),v).items,S.team.name);return true}
  if((v=a('data-run-del'))){
    if(!confirm('Delete this pay run and its pay stubs? Employees will no longer see them. This cannot be undone.'))return true;
    if(demo){flash('Preview mode: changes are not saved.');return true}
    var x=await C.from('team_pay_runs').delete().eq('id',v);if(x.error)throw x.error;await reload(true);flash('Pay run deleted.');return true}
  return false;
}
async function opsChange(t){
  if(!t.hasAttribute('data-paid-item'))return false;
  var i=(S.payItems||[]).filter(function(x){return x.id===t.getAttribute('data-paid-item')})[0],old=i.paid_method||'';S.openRun=i.pay_run_id;
  if(!demo){var r=await C.from('team_pay_items').update({paid_method:t.value||null}).eq('id',i.id);if(r.error){t.value=old;flash(errText(r.error),true);return true}}
  i.paid_method=t.value||null;render();return true;
}
function opsBind(){
  $$('.pay-run',app).forEach(function(d){d.ontoggle=function(){if(d.open)S.openRun=d.getAttribute('data-run');else if(S.openRun===d.getAttribute('data-run'))S.openRun=null}});
  var g=$('[data-gps]',app);if(g)g.ontoggle=function(){S.gpsOpen=g.open};
  var f=$('#gps-form',app);if(!f)return;
  f.onsubmit=async function(e){e.preventDefault();var m=$('.acct-msg',f),v=f.loc.value.trim(),lat=null,lng=null;m.classList.remove('error');
    if(v){var p=/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/.exec(v);if(!p||Math.abs(+p[1])>90||Math.abs(+p[2])>180){m.textContent='Write the location like 33.4484, -112.0740, or choose Use where I am now.';m.classList.add('error');return}lat=+p[1];lng=+p[2]}
    if(demo)return flash('Preview mode: changes are not saved.');
    var r=await C.from('teams').update({gps_enabled:f.on.checked,work_lat:lat,work_lng:lng,work_radius_m:+f.rad.value}).eq('id',S.team.id);
    if(r.error){m.textContent=errText(r.error);m.classList.add('error');return}
    await reload(true);flash(f.on.checked?'GPS is on for phone clock-ins.':'GPS is off.')};
}
function opsDemo(d){
  var mon=startOfWeek(new Date()),n=0;
  function mk(e,day,h,len,note){var a=addDays(mon,day);a.setHours(h,0,0,0);return {id:'p'+(n++),employee_id:e,starts_at:a.toISOString(),ends_at:new Date(a.getTime()+len*3600000).toISOString(),break_minutes:30,note:note||null}}
  S.schedWeek=mon;S.sched=[];
  [-7,0].forEach(function(o){for(var i=0;i<6;i++){S.sched.push(mk('e'+(1+i%5),o+i,8,8.5));S.sched.push(mk('e'+(1+(i+2)%5),o+i,12,8.5,i===4?'Front desk':''));if(i<5)S.sched.push(mk('e3',o+i,7,9.5))}});
  S.sched.push(mk(null,5,16,5));S.nowSched=S.sched.filter(function(s){return new Date(s.starts_at)>=mon});
  var my=S.nowSched.filter(function(s){return s.employee_id==='e2'}),his=S.nowSched.filter(function(s){return s.employee_id==='e4'});
  S.requests=[{id:'r1',status:'claimed',note:'Doctor visit',schedule_id:my[0].id,from_employee_id:'e2',to_employee_id:'e4',shift:my[0],swap:his[0]},{id:'r2',status:'open',schedule_id:his[1].id,from_employee_id:'e4',shift:his[1]}];
  S.team.gps_enabled=true;S.team.work_lat=33.4484;S.team.work_lng=-112.074;S.team.work_radius_m=150;
  S.locs=[];d.shifts.forEach(function(s,i){if(s.source!=='web')return;S.locs.push({shift_id:s.id,action:'clock_in',lat:33.4485,lng:-112.0741,accuracy_m:15});if(s.clock_out)S.locs.push({shift_id:s.id,action:'clock_out',lat:i%4?33.4483:33.4721,lng:-112.0738,accuracy_m:20})});
  S.payItems=d.employees.slice(0,3).map(function(e,i){var g=40*e.hourly_rate+(i===2?4*e.hourly_rate*1.5:0);return {id:'y'+i,pay_run_id:'run1',employee_id:e.id,employee_name:e.display_name,period_start:ymd(addDays(mon,-14)),period_end:ymd(addDays(mon,-8)),pay_date:ymd(addDays(mon,-4)),regular_hours:40,overtime_hours:i===2?4:0,rate:e.hourly_rate,overtime_multiplier:1.5,hours_pay:g,extra:i?0:45,taxes:92.5,deductions:0,gross:g+(i?0:45),net:g+(i?0:45)-92.5,paid_method:i?null:'check'}});
  S.myPay=[S.payItems[1]];
  var up=addDays(new Date(),1);function f(day,h,x){var a=addDays(up,day);a.setHours(h,0,0,0);return Object.assign({starts_at:a.toISOString(),ends_at:new Date(a.getTime()+8*3600000).toISOString(),break_minutes:30,note:null},x)}
  S.my={shifts:[f(0,9,{id:'m1',request:null}),f(2,12,{id:'m2',note:'Front desk',request:{id:'q1',status:'open'}}),f(4,9,{id:'m3',request:{id:'q2',status:'claimed',to_name:'Priya Shah',swap_starts_at:f(5,9,{}).starts_at,swap_ends_at:f(5,9,{}).ends_at}})],available:[f(3,16,{schedule_id:'a1',from_name:'Maya Chen',note:'Can anyone help?'}),f(6,8,{schedule_id:'a2',from_name:null})],asked:[f(7,9,{id:'q3',from_name:'Sam Ortiz'})],decided:[{status:'approved',mine:true,to_name:'Maya Chen',starts_at:f(8,9,{}).starts_at}]};
}

/* ---------- events ---------- */
function bindCommon(){
  opsBind();
  $$('[data-tab]',app).forEach(function(b){b.onclick=function(){S.signedTab=b.getAttribute('data-tab');S.authMsg='';render()}});
  var af=$('#team-auth',app);
  if(af)af.onsubmit=async function(e){e.preventDefault();var m=$('.acct-msg',af.parentNode);
    if(!A){m.textContent='Sign-in could not load. Reload the page.';return}
    af.querySelectorAll('button,input').forEach(function(x){x.disabled=true});m.classList.remove('error');m.textContent='Please wait…';
    try{
      if(S.signedTab==='signup'){var r=await A.signUp(af.email.value.trim(),af.pw.value);if(r&&r.needsConfirm){m.textContent='Check your email to confirm your account, then sign in.';S.authMsg=m.textContent;af.querySelectorAll('button,input').forEach(function(x){x.disabled=false});return}}
      else await A.signIn(af.email.value.trim(),af.pw.value);
      S.authMsg='';
    }catch(err){m.textContent=err.message;m.classList.add('error');S.authMsg=err.message;S.authBad=true;af.querySelectorAll('button,input').forEach(function(x){x.disabled=false})}
  };
  var cf=$('#team-create',app);
  if(cf)cf.onsubmit=async function(e){e.preventDefault();var m=$('[data-create-msg]',cf);
    try{var name=cf.name.value.trim();if(!name)throw new Error('Enter a team name.');
      var r=await C.from('teams').insert({name:name,overtime_threshold_hours:num(cf.thr.value)||40,overtime_multiplier:num(cf.mult.value)||1.5});if(r.error)throw r.error;
      S.forceManagerSetup=false;S.view='manager';await reload();flash('Team created. Add your employees below.');
    }catch(err){m.textContent=errText(err);m.classList.add('error')}
  };
  var jf=$('#team-join',app);
  if(jf)jf.onsubmit=async function(e){e.preventDefault();var m=$('[data-join-msg]',jf);
    var code=jf.code.value.trim().toUpperCase(),pin=jf.pin.value.trim();
    if(!/^[0-9A-F]{8}$/.test(code)||!/^[0-9]{4,6}$/.test(pin)){m.textContent='Enter the 8-character invite code and your PIN.';m.classList.add('error');return}
    if(demo){m.textContent='Preview mode.';return}
    var r=await C.rpc('join_team_with_code',{p_invite_code:code,p_pin:pin});
    if(r.error){m.textContent=errText(r.error);m.classList.add('error');return}
    if(r.data&&r.data.ok===false){m.textContent=r.data.message||'Check the invite code and PIN and try again.';m.classList.add('error');return}
    S.view='employee';S.forceManagerSetup=false;await reload();flash('You joined '+((r.data&&r.data.team_name)||'the team')+'.');
  };
  var sf=$('#team-settings',app);
  if(sf)sf.onsubmit=async function(e){e.preventDefault();if(demo)return flash('Preview mode: changes are not saved.');
    var r=await C.from('teams').update({name:sf.name.value.trim(),overtime_threshold_hours:num(sf.thr.value)||40,overtime_multiplier:num(sf.mult.value)||1.5}).eq('id',S.team.id);
    if(r.error)return flash(errText(r.error),true);await reload();flash('Settings saved.');};
  app.onclick=async function(ev){
    var b=ev.target.closest('button');if(!b||b.type==='submit')return;
    var act=b.getAttribute('data-act');
    try{
      if(await opsClick(b))return;
      var tierPick=b.getAttribute('data-tier');if(tierPick){return openBilling(b,'checkout',tierPick)}
      if(act==='signout'){if(demo)return;await A.signOut();return}
      if(act==='pro'){var pd=$('#pro-dialog');if(pd)pd.showModal();return}
      if(act==='close-pro'){$('#pro-dialog').close();return}
      if(act==='billing-portal'){return openBilling(b,'portal')}
      if(act==='retry-history'){b.disabled=true;S.historyAt=0;return reload(true)}
      if(act==='add-emp')return empDialog(null);
      if(act==='add-shift')return shiftDialog(null);
      if(act==='csv')return exportCsv();
      if(act==='copy-kiosk')return copyText(KIOSK_BASE+S.team.kiosk_token);
      if(act==='copy-invite')return copyText(S.team.invite_code);
      if(act==='show-setup'){S.forceManagerSetup=true;S.view='manager';return render()}
      if(act==='rotate'){
        if(!confirm('Rotate the kiosk link? The old link will stop working on every tablet.'))return;
        if(demo)return flash('Preview mode: changes are not saved.');
        var rr=await C.rpc('rotate_kiosk_token',{p_team_id:S.team.id});if(rr.error)throw rr.error;await reload();flash('Kiosk link rotated. Open the new link on your tablet.');return}
      if(act==='rotate-invite'){
        if(!confirm('Rotate the invite code? The old code will stop working immediately.'))return;
        if(demo)return flash('Preview mode: changes are not saved.');
        var ri=await C.rpc('rotate_invite_code',{p_team_id:S.team.id});if(ri.error)throw ri.error;await reload();flash('Invite code rotated. Share the new code with employees.');return}
      if(act==='unlock-team'){
        if(demo)return flash('Preview mode: changes are not saved.');
        var ut=await C.rpc('unlock_team_pin',{p_team_id:S.team.id});if(ut.error)throw ut.error;await reload();flash('Team PIN entry unlocked.');return}
      var ue=b.getAttribute('data-unlock-emp');if(ue){
        if(demo)return flash('Preview mode: changes are not saved.');
        var ur=await C.rpc('unlock_employee_pin',{p_employee_id:ue});if(ur.error)throw ur.error;await reload();flash('Employee PIN unlocked.');return}
      var ee=b.getAttribute('data-edit-emp');if(ee)return empDialog(S.employees.filter(function(x){return x.id===ee})[0]);
      var pe=b.getAttribute('data-pin-emp');if(pe)return pinDialog(S.employees.filter(function(x){return x.id===pe})[0]);
      var te=b.getAttribute('data-toggle-emp');if(te){var emp=S.employees.filter(function(x){return x.id===te})[0];if(demo)return flash('Preview mode: changes are not saved.');
        var tr=await C.from('team_employees').update({active:!emp.active}).eq('id',emp.id);if(tr.error)throw tr.error;await reload();flash(emp.active?'Employee deactivated.':'Employee reactivated.');return}
      var es=b.getAttribute('data-edit-shift');if(es)return shiftDialog(S.shifts.filter(function(x){return x.id===es})[0]);
      var fx=b.getAttribute('data-fix');if(fx){var al=findAlerts().filter(function(x){return x.key===fx})[0];if(!al)return;
        if(!al.shift)return shiftDialog(null,{employee_id:al.employee_id,day:al.day});
        if(demo)return shiftDialog(al.shift);
        // The alert can come from a copy up to 15 minutes old. Edit the current shift, so a newer punch is not overwritten.
        b.disabled=true;var cur=await C.from('team_shifts').select(SHIFT_COLS).eq('id',al.shift.id).maybeSingle();if(cur.error)throw cur.error;b.disabled=false;
        if(!cur.data){await reload();return flash('That shift was deleted.',true)}
        return shiftDialog(cur.data)}
      var ds=b.getAttribute('data-dismiss');if(ds){dismissAlert(ds);return render()}
      var im=b.getAttribute('data-images');if(im)return imagesDialog((S.view==='employee'||demo==='employee'?S.empShifts:S.shifts).filter(function(x){return x.id===im})[0]);
      var rg=b.getAttribute('data-range');if(rg){if(rg!=='custom')setRange(rg);else S.range='custom';
        if(demo){S.shifts=(S.allShifts||[]).filter(function(s){var d=new Date(s.clock_in);return d>=S.from&&d<addDays(S.to,1)});return render()}
        return reload()}
      var pu=b.getAttribute('data-punch');if(pu){if(demo)return flash('Preview mode: punches are not saved.');b.disabled=true;var lbl=b.textContent;
        try{await punchHere(b,pu)}catch(e){b.textContent=lbl;throw e}return}
    }catch(err){flash(errText(err),true);b.disabled=false}
  };
  app.onchange=async function(ev){
    var t=ev.target;
    if(await opsChange(t))return;
    if(t.hasAttribute('data-approve')){if(demo)return;var on=t.checked,sid=t.getAttribute('data-approve'),r=await C.from('team_shifts').update({approved:on}).eq('id',sid);
      if(r.error){flash(errText(r.error),true);t.checked=!on;return}
      [S.shifts,S.history,S.open].forEach(function(l){l.forEach(function(s){if(s.id===sid)s.approved=on})});drawAlerts();return}
    if(t.hasAttribute('data-from')||t.hasAttribute('data-to')){
      var f=parseYmd($('[data-from]',app).value),to=parseYmd($('[data-to]',app).value);if(!f||!to)return;if(to<f){var x=f;f=to;to=x}
      S.from=f;S.to=to;S.range='custom';
      if(demo){S.shifts=(S.allShifts||[]).filter(function(s){var d=new Date(s.clock_in);return d>=S.from&&d<addDays(S.to,1)});return render()}
      reload();
    }
  };
}

/* ---------- boot ---------- */
setRange('week');
function boot(){
  A=window.TPAuth;
  if(!A){if(demo){render();return}app.innerHTML='<p class="notice">The Team Time Clock could not load. Check your connection and reload the page.</p>';return}
  C=A.client;
  if(demo){render();return}
  var lastUid=undefined;
  A.onChange(function(st){
    var uid=st.user?st.user.id:null;
    user=st.user||null;
    if(uid===lastUid)return;lastUid=uid;
    S.team=null;S.sched=null;S.nowSched=[];S.requests=[];S.locs=[];S.payItems=null;S.schedWeek=null;S.my=null;S.myPay=[];S.memberships=[];S.history=[];S.historyAt=0;S.historyFrom=null;S.historyError=false;ai=null;S.view=null;S.forceManagerSetup=false;S.msg='';
    if(!user){render();return}
    app.innerHTML='<p class="notice">Loading your team…</p>';
    reload();
  });
  clearInterval(refreshTimer);
  refreshTimer=setInterval(function(){if(user&&document.visibilityState==='visible'&&!document.querySelector('dialog[open]')&&!(document.activeElement&&app.contains(document.activeElement)&&/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))&&S.team&&S.view!=='employee')reload(true)},60000);
}
if(window.TPAuth)boot();else{var tries=0;var w=setInterval(function(){tries++;if(window.TPAuth){clearInterval(w);boot()}else if(tries>100){clearInterval(w);boot()}},100)}
})();
