/* TimePuncher — pure calculation functions, also usable in Node.js. */
(function(root){
'use strict';
const DAY=86400000;
function assert(ok,msg){if(!ok)throw new Error(msg)}
function num(v,min=0,max=1e12){assert(String(v).trim()!==''&&Number.isFinite(+v)&&+v>=min&&+v<=max,`Enter a number between ${min} and ${max}.`);return +v}
function minutes(v){assert(/^\d{2}:\d{2}$/.test(v),'Enter a valid time.');const [h,m]=v.split(':').map(Number);assert(h<24&&m<60,'Enter a valid time.');return h*60+m}
function shift(start,end,br=0){const a=minutes(start),b=minutes(end),raw=(b-a+1440)%1440; br=num(br,0,1440);assert(br<=raw,'Break cannot exceed shift length.');return raw-br}
function duration(m){let sign=m<0?'−':'';m=Math.round(Math.abs(m));return `${sign}${Math.floor(m/60).toLocaleString('en-US')}h ${String(m%60).padStart(2,'0')}m`}
function date(v){assert(/^\d{4}-\d{2}-\d{2}$/.test(v),'Enter a valid date.');const d=new Date(v+'T00:00:00Z');assert(!isNaN(d)&&d.toISOString().slice(0,10)===v,'Enter a valid date.');return d}
function datetime(v){assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v),'Enter a date and time.');date(v.slice(0,10));minutes(v.slice(11,16));const d=new Date(v+'Z');assert(!isNaN(d),'Invalid date/time.');return d}
function iso(d){return d.toISOString().replace('T',' ').replace(/\.\d{3}Z$/,' UTC')}
function pay(hours,rate,threshold=40,mult=1.5){hours=num(hours);rate=num(rate);threshold=num(threshold);mult=num(mult,1,10);const regular=Math.min(hours,threshold),ot=Math.max(0,hours-threshold);return {regular,ot,total:(regular+ot*mult)*rate}}
function business(a,b,includeEnd){let start=date(a).getTime(),end=date(b).getTime();assert(end>=start,'End must be on or after start.');let n=Math.round((end-start)/DAY)+(includeEnd?1:0);let count=Math.floor(n/7)*5;for(let i=0;i<n%7;i++){let d=new Date(start+i*DAY).getUTCDay();if(d>0&&d<6)count++}return count}
function age(a,b){let start=date(a),end=date(b);assert(end>=start,'Reference date must not precede birth date.');const addMonths=(d,n)=>{let x=new Date(d);x.setUTCDate(1);x.setUTCMonth(x.getUTCMonth()+n);const last=new Date(x);last.setUTCMonth(last.getUTCMonth()+1,0);x.setUTCDate(Math.min(d.getUTCDate(),last.getUTCDate()));return x};let months=(end.getUTCFullYear()-start.getUTCFullYear())*12+end.getUTCMonth()-start.getUTCMonth();if(addMonths(start,months)>end)months--;return {years:Math.floor(months/12),months:months%12,days:Math.round((end-addMonths(start,months))/DAY),total:Math.round((end-start)/DAY)}}
function formatZone(d,z){return new Intl.DateTimeFormat('en-US',{timeZone:z,year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(d)}
function wallParts(d,z){let p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:z,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(d).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`}
function zoned(v,z,choice='earlier'){let base=datetime(v).getTime(),target=v.length===16?v+':00':v;let offsets=new Set();for(let h=-36;h<=36;h+=6){let x=base+h*3600000;offsets.add(datetime(wallParts(new Date(x),z)).getTime()-x)}let candidates=[...offsets].map(o=>base-o).filter(t=>wallParts(new Date(t),z)===target).sort((a,b)=>a-b);assert(candidates.length,'That local time does not exist in this zone (daylight-saving transition).');return {date:new Date(choice==='later'?candidates.at(-1):candidates[0]),ambiguous:candidates.length>1}}
const api={DAY,assert,num,minutes,shift,duration,date,datetime,iso,pay,business,age,formatZone,zoned};if(typeof module==='object')module.exports=api;else root.TM=api;
})(globalThis);
