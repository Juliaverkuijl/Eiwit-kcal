import {sendPush} from './push.js';
const reply=(o,status=200)=>new Response(JSON.stringify(o),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
const enc=new TextEncoder();async function sha(s){const d=await crypto.subtle.digest('SHA-256',enc.encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join('')}
const validDate=s=>/^\d{4}-\d{2}-\d{2}$/.test(s);
export async function onRequest({request,env,context}){
 if(!env.DB||!env.DIARY_SECRET)return reply({error:'Cloudflare database ontbreekt'},503);
 const token=(request.headers.get('Authorization')||'').replace(/^Bearer\s+/i,'');if(!/^[a-f0-9]{64}$/.test(token))return reply({error:'Telefoon niet gekoppeld'},401);
 try{const hash=await sha(env.DIARY_SECRET+':'+token);const device=await env.DB.prepare('SELECT token_hash FROM diary_devices WHERE token_hash=? AND revoked=0 AND expires_at>?').bind(hash,new Date().toISOString()).first();if(!device)return reply({error:'Koppeling verlopen'},401);
 const id=await sha(env.DIARY_SECRET+':julia');
 if(request.method==='GET'){
  const url=new URL(request.url), raw=url.searchParams.get('after');
  const after=raw===null?0:Number(raw);
  if(!Number.isSafeInteger(after)||after<0)return reply({error:'Ongeldige synchronisatiepositie'},400);
  const rows=await env.DB.prepare("SELECT seq,op_id,type,date_key,entry_id,value FROM diary_operations WHERE seq>? AND type IN ('upsert','delete','closed','settings') ORDER BY seq ASC LIMIT 301").bind(after).all();
  const found=rows.results||[], page=found.slice(0,300);
  let legacy=null;
  if(after===0)legacy=await env.DB.prepare('SELECT payload FROM shared_diary WHERE id=?').bind(id).first();
  return reply({...(after===0?{data:legacy?JSON.parse(legacy.payload):{diary:{}}}:{}),ops:page.map(x=>({opId:x.op_id,type:x.type,date:x.date_key,id:x.entry_id,value:JSON.parse(x.value),seq:x.seq})),cursor:page.length?page[page.length-1].seq:after,hasMore:found.length>300});
 }
 if(request.method==='POST'){
  const raw=await request.text();if(raw.length>200000)return reply({error:'Te veel gegevens'},413);let body;try{body=JSON.parse(raw)}catch{return reply({error:'Ongeldige JSON'},400)}
  if(!Array.isArray(body.ops)||body.ops.length>60)return reply({error:'Ongeldige wijzigingen'},400);
  const stmts=[];const candidates=[];const seenEntries=new Set();
  for(const op of body.ops){if(!op||typeof op.opId!=='string'||!/^[0-9a-f-]{36}$/i.test(op.opId)||!['upsert','delete','closed','settings'].includes(op.type)||typeof op.date!=='string'||typeof op.id!=='string'||(op.type!=='settings'&&!validDate(op.date)))return reply({error:'Ongeldige registratie'},400);const val=JSON.stringify(op.value??null);if(val.length>50000||op.id.length>120)return reply({error:'Registratie te groot'},413);
   const key=JSON.stringify([op.date,op.id]);
   if(op.type==='upsert'&&op.value?.name&&op.notify===true&&!seenEntries.has(key)){
    candidates.push({op,index:stmts.length});
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO diary_operations(op_id,type,date_key,entry_id,value) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM diary_operations WHERE date_key=? AND entry_id=? AND type='upsert')").bind(op.opId,op.type,op.date,op.id,val,op.date,op.id));
   }
   if(op.type==='upsert')seenEntries.add(key);
   stmts.push(env.DB.prepare('INSERT OR IGNORE INTO diary_operations(op_id,type,date_key,entry_id,value) VALUES(?,?,?,?,?)').bind(op.opId,op.type,op.date,op.id,val));
  }
  const results=stmts.length?await env.DB.batch(stmts):[];
  const newItems=candidates.filter(c=>results[c.index]?.meta?.changes===1).map(c=>c.op);
  if(newItems.length){const job=sendPush(env,hash,{count:newItems.length,opId:newItems[0].opId}).catch(e=>console.log('Push verzending mislukt',String(e)));if(context?.waitUntil)context.waitUntil(job);else await job}return reply({ok:true});
 }
 return reply({error:'Methode niet toegestaan'},405);
 }catch(e){const message=String(e?.message||e||'');console.error('Diary API:',message);if(/exceeded.*(row|read|limit)|daily.*limit|quota/i.test(message))return reply({error:'Cloudflare D1 daglimiet bereikt. Synchronisatie hervat na reset van de limiet.'},503);if(/no such table/i.test(message))return reply({error:'Databasetabel ontbreekt: '+(message.match(/no such table:\s*([\w]+)/i)?.[1]||'onbekend')},503);return reply({error:'Database tijdelijk niet beschikbaar. Probeer later opnieuw.'},503)}
}
