/* TimePuncher kit: shared helpers for the tracking tools (formatting, CSV, PDF, print, dialogs, backup note). */
(function(){'use strict';
const S=window.TPStore;
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad=n=>String(n).padStart(2,'0');
const money=n=>(+n||0).toLocaleString('en-US',{style:'currency',currency:'USD'});
const hrs=ms=>(ms/3600000);
const dec=(n,d=2)=>(+n||0).toFixed(d);
function dur(ms,sec){ms=Math.max(0,Math.round(ms/1000))*1000;const s=Math.floor(ms/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60);return sec?`${pad(h)}:${pad(m)}:${pad(s%60)}`:`${h}h ${pad(m)}m`}
const ymd=d=>{d=new Date(d);return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`};
const hm=d=>{d=new Date(d);return `${pad(d.getHours())}:${pad(d.getMinutes())}`};
const localInput=d=>ymd(d)+'T'+hm(d);
const niceDate=d=>new Date(d).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});
const niceTime=d=>new Date(d).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});
function weekStart(d){d=new Date(d);d.setHours(0,0,0,0);const day=(d.getDay()+6)%7;d.setDate(d.getDate()-day);return d}
/* CSV */
const cell=v=>{v=v==null?'':String(v);if(/^[=+\-@\t\r]/.test(v)&&!/^-?\d/.test(v))v="'"+v;return /[",\n\r]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v};
const toCSV=(header,rows)=>[header,...rows].map(r=>r.map(cell).join(',')).join('\r\n')+'\r\n';
function parseCSV(text){const rows=[];let row=[],f='',q=false;for(let i=0;i<text.length;i++){const c=text[i];if(q){if(c==='"'){if(text[i+1]==='"'){f+='"';i++}else q=false}else f+=c}else if(c==='"')q=true;else if(c===','){row.push(f);f=''}else if(c==='\n'||c==='\r'){if(c==='\r'&&text[i+1]==='\n')i++;row.push(f);f='';if(row.some(x=>x!==''))rows.push(row);row=[]}else f+=c}row.push(f);if(row.some(x=>x!==''))rows.push(row);return rows}
function download(name,data,type){const blob=data instanceof Blob?data:new Blob([data],{type});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},1000)}
const downloadCSV=(name,header,rows)=>download(name,'\ufeff'+toCSV(header,rows),'text/csv;charset=utf-8');
/* Minimal PDF writer (Helvetica, US Letter, text tables). No external libraries. */
const W={' ':278,'!':278,'"':355,'#':556,'$':556,'%':889,'&':667,"'":191,'(':333,')':333,'*':389,'+':584,',':278,'-':333,'.':278,'/':278,':':278,';':278,'<':584,'=':584,'>':584,'?':556,'@':1015,'[':278,'\\':278,']':278,'^':469,'_':556,'`':333,'{':334,'|':260,'}':334,'~':584};
const cw=c=>W[c]||(/[0-9]/.test(c)?556:/[A-Z]/.test(c)?(c==='I'?278:c==='M'?833:c==='W'?944:667):/[a-z]/.test(c)?('ijl'.includes(c)?222:'ft'.includes(c)?278:'mw'.includes(c)?(c==='m'?833:722):'r'===c?333:500):556);
const tw=(s,size)=>[...s].reduce((a,c)=>a+cw(c),0)*size/1000;
const ascii=s=>String(s==null?'':s).replace(/[\u2013\u2014]/g,'-').replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"').replace(/\u2026/g,'...').replace(/\u00b7/g,'-').replace(/[^\x20-\x7e]/g,'?');
const pesc=s=>s.replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');
function fit(s,size,max){s=ascii(s);if(tw(s,size)<=max)return s;while(s.length&&tw(s+'...',size)>max)s=s.slice(0,-1);return s+'...'}
function pdf(o){/* o: {title, subtitle, meta:[[k,v]], header:[], rows:[[]], widths:[], align:[], summary:[[k,v]]} */
const PW=612,PH=792,M=44,usable=PW-2*M;const pages=[];let ops=[],y;const accent='0.58 0.2 0.92';
const newPage=()=>{ops=[];pages.push(ops);y=PH-M};
const text=(s,x,yy,size,bold,color)=>{ops.push(`BT /${bold?'F2':'F1'} ${size} Tf ${color||'0.1 0.1 0.1'} rg ${x.toFixed(2)} ${yy.toFixed(2)} Td (${pesc(ascii(s))}) Tj ET`)};
const line=(x1,y1,x2,y2,c,w)=>ops.push(`${c||'0.75 0.75 0.75'} RG ${w||0.6} w ${x1} ${y1} m ${x2} ${y2} l S`);
newPage();text(o.title||'TimePuncher',M,y-18,18,true);y-=26;if(o.subtitle){text(o.subtitle,M,y-10,10,false,'0.35 0.35 0.35');y-=16}
(o.meta||[]).forEach(([k,v])=>{text(k+':',M,y-10,9.5,true);text(v,M+tw(ascii(k)+': ',9.5)+2,y-10,9.5);y-=14});
y-=6;line(M,y,PW-M,y,accent,1.2);y-=8;
const n=(o.header||[]).length;const ws=(o.widths||Array(n).fill(1));const tot=ws.reduce((a,b)=>a+b,0);const colW=ws.map(w=>w/tot*usable);const xs=colW.map((_,i)=>M+colW.slice(0,i).reduce((a,b)=>a+b,0));const al=o.align||[];
const cellText=(s,i,yy,size,bold)=>{const max=colW[i]-6;const t=fit(s,size,max);const x=al[i]==='r'?xs[i]+colW[i]-3-tw(t,size):xs[i]+3;text(t,x,yy,size,bold)};
const head=()=>{if(!n)return;o.header.forEach((h,i)=>cellText(h,i,y-11,9,true));y-=16;line(M,y,PW-M,y,'0.4 0.4 0.4',0.8);y-=2};
head();
(o.rows||[]).forEach((r,ri)=>{if(y<M+30){newPage();head()}if(ri%2===1){ops.push(`0.96 0.96 0.96 rg ${M} ${(y-14).toFixed(2)} ${usable} 14 re f`)}r.forEach((c,i)=>cellText(c,i,y-10.5,8.5,false));y-=14});
if(!(o.rows||[]).length&&n){text('No entries.',M+3,y-11,9);y-=16}
line(M,y,PW-M,y,'0.4 0.4 0.4',0.8);y-=10;
(o.summary||[]).forEach(([k,v])=>{if(y<M+20)newPage();text(k,M,y-11,10,true);const t=ascii(v);text(t,PW-M-tw(t,10),y-11,10,true);y-=16});
pages.forEach((p,i)=>{p.push(`BT /F1 8 Tf 0.45 0.45 0.45 rg ${M} 24 Td (${pesc('time-puncher.com - generated '+new Date().toLocaleDateString('en-US')+' - page '+(i+1)+' of '+pages.length)}) Tj ET`)});
const objs=[];objs[1]='<< /Type /Catalog /Pages 2 0 R >>';objs[3]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';objs[4]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';objs[5]='<< /Producer (TimePuncher) /Title ('+pesc(ascii(o.title||'TimePuncher'))+') >>';
const kids=[];pages.forEach((p,i)=>{const pn=6+i*2,cn=pn+1;kids.push(pn+' 0 R');const body=p.join('\n');objs[pn]=`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cn} 0 R >>`;objs[cn]=`<< /Length ${body.length} >>\nstream\n${body}\nendstream`});
objs[2]=`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
let out='%PDF-1.4\n';const off=[];for(let i=1;i<objs.length;i++){off[i]=out.length;out+=`${i} 0 obj\n${objs[i]}\nendobj\n`}
const x=out.length;out+=`xref\n0 ${objs.length}\n0000000000 65535 f \n`+off.slice(1).map(v=>String(v).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${x}\n%%EOF\n`;
const bytes=new Uint8Array(out.length);for(let i=0;i<out.length;i++)bytes[i]=out.charCodeAt(i)&255;return new Blob([bytes],{type:'application/pdf'})}
const downloadPDF=(name,o)=>download(name,pdf(o));
/* Print: builds a clean sheet and prints only it (use "Save as PDF" in the print dialog). */
function print(o){let el=document.getElementById('tp-print');if(!el){el=document.createElement('div');el.id='tp-print';document.body.appendChild(el)}
el.innerHTML=`<h1>${esc(o.title)}</h1>${o.subtitle?`<p class="tp-print-sub">${esc(o.subtitle)}</p>`:''}${(o.meta||[]).map(([k,v])=>`<p><strong>${esc(k)}:</strong> ${esc(v)}</p>`).join('')}<table><thead><tr>${(o.header||[]).map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${(o.rows||[]).map(r=>`<tr>${r.map((c,i)=>`<td${(o.align||[])[i]==='r'?' class="r"':''}>${esc(c)}</td>`).join('')}</tr>`).join('')||'<tr><td>No entries.</td></tr>'}</tbody></table>${(o.summary||[]).map(([k,v])=>`<p class="tp-print-sum"><strong>${esc(k)}</strong><span>${esc(v)}</span></p>`).join('')}<p class="tp-print-foot">time-puncher.com</p>`;
document.body.classList.add('tp-printing');const done=()=>{document.body.classList.remove('tp-printing');window.removeEventListener('afterprint',done)};window.addEventListener('afterprint',done);window.print();setTimeout(done,1500)}
/* Toast */
function toast(msg){let t=document.querySelector('.toast');if(!t){t=document.createElement('div');t.className='toast';t.setAttribute('role','status');document.body.appendChild(t)}t.textContent=msg;t.hidden=false;clearTimeout(toast.t);toast.t=setTimeout(()=>{t.hidden=true},2600)}
/* Dialog form: fields [{name,label,type,value,options,step,min,required}] → Promise<values|null|'delete'> */
function dialog({title,fields,submit='Save',danger}){return new Promise(res=>{const d=document.createElement('dialog');d.className='tp-dialog';
d.innerHTML=`<form method="dialog"><h2>${esc(title)}</h2><div class="form-grid">${fields.map(f=>f.type==='select'?`<label class="field"><span>${esc(f.label)}</span><select name="${f.name}">${f.options.map(([v,t])=>`<option value="${esc(v)}"${String(v)===String(f.value)?' selected':''}>${esc(t)}</option>`).join('')}</select></label>`:`<label class="field"><span>${esc(f.label)}</span><input name="${f.name}" type="${f.type||'text'}" value="${esc(f.value??'')}"${f.step?` step="${f.step}"`:''}${f.min!=null?` min="${f.min}"`:''}${f.required?' required':''}${f.maxlength?` maxlength="${f.maxlength}"`:''}></label>`).join('')}</div><p class="error" role="alert" hidden></p><div class="actions"><button class="primary" value="ok" type="submit">${esc(submit)}</button><button class="secondary" value="cancel" type="button" data-cancel>Cancel</button>${danger?`<button class="secondary tp-danger" type="button" data-del>${esc(danger)}</button>`:''}</div></form>`;
document.body.appendChild(d);const f=d.querySelector('form');let result=null;
f.onsubmit=e=>{e.preventDefault();if(!f.reportValidity())return;result=Object.fromEntries(new FormData(f));d.close()};
d.querySelector('[data-cancel]').onclick=()=>d.close();const del=d.querySelector('[data-del]');if(del)del.onclick=()=>{result='delete';d.close()};
d.addEventListener('close',()=>{d.remove();res(result)});d.showModal();const first=f.querySelector('input,select');if(first)first.focus()})}
/* "Your data is saved in this browser" note with backup buttons. */
function dataNote(host){const box=document.createElement('div');box.className='data-note';
box.innerHTML=`<p><strong>Your data is saved in this browser.</strong> Nothing is uploaded. Download a backup to keep it safe or move it to another device.</p><div class="data-note-actions"><button type="button" class="secondary" data-backup>Export backup</button><label class="secondary file-btn">Import backup<input type="file" accept="application/json,.json" data-restore hidden></label></div>`;
host.appendChild(box);box.querySelector('[data-backup]').onclick=()=>{S.downloadBackup();toast('Backup downloaded')};
box.querySelector('[data-restore]').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{const n=S.importAll(JSON.parse(await file.text()),{merge:true});toast('Restored '+n+' saved item'+(n===1?'':'s'));setTimeout(()=>location.reload(),700)}catch(err){toast(err.message||'Could not read that file')}e.target.value=''};return box}
function exportBar(host,{csv,pdf:pdfFn,print:printFn}){const bar=document.createElement('div');bar.className='share-actions tp-export';
const b=(label,fn)=>{const x=document.createElement('button');x.type='button';x.className='secondary';x.textContent=label;x.onclick=fn;bar.appendChild(x);return x};
if(csv)b('Download CSV',csv);if(pdfFn)b('Download PDF',pdfFn);if(printFn)b('Print',printFn);host.appendChild(bar);return bar}
window.TPKit={esc,pad,money,hrs,dec,dur,ymd,hm,localInput,niceDate,niceTime,weekStart,toCSV,parseCSV,download,downloadCSV,pdf,downloadPDF,print,toast,dialog,dataNote,exportBar};
})();
