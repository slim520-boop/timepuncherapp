(function(){
var root=document.getElementById('paycal-picker');if(!root)return;
var H={};try{H=JSON.parse(root.getAttribute('data-holidays')||'{}')}catch(e){}
var MN=['January','February','March','April','May','June','July','August','September','October','November','December'];
var WD=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
var freq=document.getElementById('pc-freq'),wd=document.getElementById('pc-wd'),wk=document.getElementById('pc-wk'),dt=document.getElementById('pc-date'),wkw=document.getElementById('pc-wk-wrap'),sum=document.getElementById('pc-summary'),tbl=document.getElementById('pc-table');
var Y=2027,DAY=86400000;
function utc(y,m,d){return Date.UTC(y,m,d)}
function iso(t){var d=new Date(t);return d.getUTCFullYear()+'-'+('0'+(d.getUTCMonth()+1)).slice(-2)+'-'+('0'+d.getUTCDate()).slice(-2)}
function parse(s){var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(s||'');return m?utc(+m[1],+m[2]-1,+m[3]):null}
function label(t){var d=new Date(t);return WD[d.getUTCDay()].slice(0,3)+', '+MN[d.getUTCMonth()].slice(0,3)+' '+d.getUTCDate()}
function render(firstT,step){
 var jan1=utc(Y,0,1),end=utc(Y,11,31),list=[],t=firstT;
 while(t<=end){list.push(t);t+=step*DAY}
 var cnt={};list.forEach(function(x){var m=new Date(x).getUTCMonth();cnt[m]=(cnt[m]||0)+1});
 var big=step===7?5:3,months=[];
 for(var m=0;m<12;m++)if((cnt[m]||0)>=big)months.push(MN[m]);
 var f=new Date(firstT);
 sum.textContent=(step===7?'Weekly':'Biweekly')+' on '+WD[f.getUTCDay()]+'s, first 2027 payday '+label(firstT)+': '+list.length+' paydays in 2027, last on '+label(list[list.length-1])+'. Months with '+big+' paydays: '+(months.length?months.join(', '):'none')+'.';
 var h='<table><thead><tr><th>#</th><th>Payday</th><th>Paydays in month</th><th>Federal holiday?</th></tr></thead><tbody>';
 var seen={};
 list.forEach(function(x,i){var d=new Date(x),m=d.getUTCMonth();seen[m]=(seen[m]||0)+1;var hol=H[iso(x)];
  h+='<tr'+(cnt[m]>=big?' class="pc-3"':'')+'><td>'+(i+1)+'</td><td>'+label(x)+(hol?'*':'')+'</td><td>'+MN[m]+': '+seen[m]+' of '+cnt[m]+'</td><td>'+(hol?hol:'')+'</td></tr>'});
 h+='</tbody></table>';
 tbl.innerHTML=h;
}
function fromDate(){
 var t=parse(dt.value);if(t===null)return;
 var step=+freq.value,jan1=utc(Y,0,1),k=(((t-jan1)/DAY)%step+step)%step,first=jan1+k*DAY;
 var d=new Date(first);wd.value=String(d.getUTCDay());wk.value=d.getUTCDate()>7?'2':'1';
 render(first,step);
}
function fromSelectors(){
 var step=+freq.value,target=+wd.value,w=+wk.value;
 var d=1;while(new Date(utc(Y,0,d)).getUTCDay()!==target)d++;
 if(step===14&&w===2)d+=7;
 var t=utc(Y,0,d);dt.value=iso(t);render(t,step);
}
function toggle(){wkw.style.display=(+freq.value===14)?'':'none'}
freq.addEventListener('change',function(){toggle();fromSelectors()});
wd.addEventListener('change',fromSelectors);wk.addEventListener('change',fromSelectors);
dt.addEventListener('change',fromDate);dt.addEventListener('input',fromDate);
toggle();wd.value='5';wk.value='1';fromSelectors();
})();
