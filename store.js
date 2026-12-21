/* TimePuncher storage: the one module that reads and writes saved data.
   Everything lives in localStorage under namespaced keys "tp:v1:<key>".
   A remote adapter (e.g. Supabase sync) can be attached later with TPStore.setRemote().
   Each key's last edit time is kept in _meta.k so optional cloud sync can merge per key (newest wins). */
(function(){'use strict';
var SCHEMA=1,PREFIX='tp:v'+SCHEMA+':',META='_meta';
var mem={},ok=true,subs={},remote=null;
try{var t=PREFIX+'_probe';localStorage.setItem(t,'1');localStorage.removeItem(t)}catch(e){ok=false}
function full(key){return PREFIX+key}
function readRaw(key){try{return ok?localStorage.getItem(full(key)):(Object.prototype.hasOwnProperty.call(mem,key)?mem[key]:null)}catch(e){return null}}
function writeRaw(key,str){if(ok){try{localStorage.setItem(full(key),str);return true}catch(e){}}mem[key]=str;return false}
function emit(key,value,source){[key,'*'].forEach(function(k){(subs[k]||[]).slice().forEach(function(fn){try{fn(value,key,source||'local')}catch(e){console.error(e)}})})}
function meta(){try{var m=JSON.parse(readRaw(META)||'{}');return m&&typeof m==='object'?m:{}}catch(e){return {}}}
function stamp(key,ts){var m=meta();m.schema=SCHEMA;var now=new Date().toISOString();m.updatedAt=now;if(key){m.k=m.k&&typeof m.k==='object'?m.k:{};m.k[key]=ts||now}writeRaw(META,JSON.stringify(m))}
function keyTime(key){var m=meta();return (m.k&&m.k[key])||null}
function get(key,fallback){var v=readRaw(key);if(v==null)return fallback===undefined?null:fallback;try{return JSON.parse(v)}catch(e){return fallback===undefined?null:fallback}}
function set(key,value){if(value===undefined)return remove(key);writeRaw(key,JSON.stringify(value));stamp(key);emit(key,value);if(remote&&remote.push){try{remote.push(key,value)}catch(e){}}return value}
function remove(key){if(ok){try{localStorage.removeItem(full(key))}catch(e){}}delete mem[key];stamp(key);emit(key,null);if(remote&&remote.push){try{remote.push(key,null)}catch(e){}}}
function update(key,fn,fallback){return set(key,fn(get(key,fallback)))}
function keys(prefix){prefix=prefix||'';var out=[];if(ok){for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf(PREFIX)===0){k=k.slice(PREFIX.length);if(k!==META&&k.indexOf(prefix)===0)out.push(k)}}}else{Object.keys(mem).forEach(function(k){if(k!==META&&k.indexOf(prefix)===0)out.push(k)})}return out.sort()}
function uid(){return Date.now().toString(36)+Math.random().toString(36).slice(2,8)}
/* Collections: arrays of records with an id, stored under one key. */
function list(ns){var v=get(ns,[]);return Array.isArray(v)?v:[]}
function add(ns,item){var rec=Object.assign({id:uid(),createdAt:new Date().toISOString()},item);set(ns,list(ns).concat([rec]));return rec}
function put(ns,item){var arr=list(ns),i=arr.findIndex(function(r){return r.id===item.id});if(i<0)return add(ns,item);arr[i]=Object.assign({},arr[i],item,{updatedAt:new Date().toISOString()});set(ns,arr);return arr[i]}
function del(ns,id){set(ns,list(ns).filter(function(r){return r.id!==id}))}
function subscribe(key,fn){(subs[key]=subs[key]||[]).push(fn);return function(){subs[key]=(subs[key]||[]).filter(function(f){return f!==fn})}}
function exportAll(){var data={};keys().forEach(function(k){data[k]=get(k)});return {app:'TimePuncher',schema:SCHEMA,exportedAt:new Date().toISOString(),data:data}}
function importAll(obj,opts){opts=opts||{};if(!obj||obj.app!=='TimePuncher'||typeof obj.data!=='object')throw new Error('That file is not a TimePuncher backup.');if(obj.schema>SCHEMA)throw new Error('This backup was made by a newer version of TimePuncher.');if(!opts.merge)keys().forEach(function(k){if(k.indexOf('ui.')!==0)remove(k)});var n=0;Object.keys(obj.data).forEach(function(k){set(k,obj.data[k]);n++});return n}
function downloadBackup(){var blob=new Blob([JSON.stringify(exportAll(),null,2)],{type:'application/json'});var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='timepuncher-backup-'+new Date().toISOString().slice(0,10)+'.json';document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},500)}
function clear(){keys().forEach(remove)}
function setRemote(adapter){remote=adapter||null}
/* Used by sync: write a value that came from the cloud, keep its edit time, and don't echo it back. */
function applyRemote(key,value,ts){if(value===null||value===undefined){if(ok){try{localStorage.removeItem(full(key))}catch(e){}}delete mem[key]}else writeRaw(key,JSON.stringify(value));stamp(key,ts);emit(key,value===undefined?null:value,'remote')}
function has(key){return readRaw(key)!=null}
window.addEventListener('storage',function(e){if(!e.key||e.key.indexOf(PREFIX)!==0)return;var k=e.key.slice(PREFIX.length);if(k===META)return;var v=null;try{v=e.newValue==null?null:JSON.parse(e.newValue)}catch(x){}emit(k,v,'tab')});
window.TPStore={schema:SCHEMA,prefix:PREFIX,persistent:ok,get:get,set:set,remove:remove,update:update,keys:keys,list:list,add:add,put:put,del:del,uid:uid,subscribe:subscribe,exportAll:exportAll,importAll:importAll,downloadBackup:downloadBackup,clear:clear,setRemote:setRemote,applyRemote:applyRemote,keyTime:keyTime,meta:meta,has:has};
})();
