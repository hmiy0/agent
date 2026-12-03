import {parseLead,reviewLead} from './agent.mjs';
import {hasSecret,keyedHash,makeSignedHeaders,verifyEnvelope} from './signing.mjs';
const DAY=86400_000;
const LIMIT=2048;
const BASE={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'same-origin'};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const reply=(status,data,extra={})=>new Response(JSON.stringify(data),{status,headers:{...BASE,'content-type':'application/json; charset=utf-8',...extra}});
const err=(status,error)=>reply(status,{error},status===429?{'retry-after':'60'}:{});
const jsonType=request=>/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'');
const scopeIP=request=>request.headers.get('cf-connecting-ip') || 'local-or-unknown';
async function limitedText(request) {
  if (Number(request.headers.get('content-length'))>LIMIT) throw Error('too_large');
  const chunks=[];
  let size=0;
  if (!request.body) return '';
  const reader=request.body.getReader();
  try {
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>LIMIT)throw Error('too_large');
      chunks.push(value);
    }
  } catch(e) { await reader.cancel().catch(()=>{}); throw e; }
  finally { reader.releaseLock(); }
  const bytes=new Uint8Array(size);
  let p=0; for(const c of chunks){bytes.set(c,p);p+=c.length;}
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
}
const isChanged=res=>Number(res?.meta?.changes || 0)>0;
function boundedInt(v, defaultValue, maximum) {
  const x = Number(v); return Number.isInteger(x)&&x>=1 ? Math.min(x,maximum) : defaultValue;
}
function makeWebhookURL(env, origin) {
  if(!env.WH_ENDPOINT) return new URL('/api/webhook',origin);
  const u=new URL(env.WH_ENDPOINT);
  if(u.username||u.password||u.search||u.hash||u.pathname!=='/api/webhook'||
     (u.protocol!=='https:' && !(u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))))
    throw Error('invalid_webhook_url');
  return u;
}
async function failQueued(db,id,stage){
  await db.prepare("UPDATE leads SET status='failed',summary=? WHERE id=? AND status='queued'").bind('Сбой доставки ('+stage+').',id).run();
}
async function sendWebhook(env,origin,id,fetcher,now) {
  let stage='webhook_url';
  try {
    const url=makeWebhookURL(env,origin);
    const raw=JSON.stringify({type:'lead.created',id});
    for (let attempt=0;attempt<(env.WH_ENDPOINT?2:1);attempt++){
      try {
        stage='webhook_signature';
        const signed=await makeSignedHeaders(env.WEBHOOK_SECRET,raw,now());
        stage='webhook_receive';
        const res=env.WH_ENDPOINT
          ? await fetcher(new Request(url.href,{method:'POST',headers:signed,body:raw,redirect:'manual',signal:AbortSignal.timeout(22000)}))
          : await consumeEnvelope(raw,signed,env,fetcher,now);
        if (res.ok) return;
        stage='webhook_http_'+res.status;
        if(res.status<500) break;
      } catch (error) {
        const name=error?.name||'';
        if(/^[A-Za-z]{3,48}$/.test(name))stage+='_'+name;
      }
    }
  } catch { /* don't disclose transport or signing details */ }
  await failQueued(env.DB,id,stage).catch(()=>{});
}
async function receiveWebhook(request,env,fetcher,now) {
  if(!hasSecret(env)||!env.DB) return err(503,'Приём заявок временно недоступен.');
  if(!jsonType(request))return err(415,'Ожидается JSON.');
  let raw;
  try {raw=await limitedText(request);}catch{return err(413,'Тело запроса слишком большое или не UTF-8.');}
  return consumeEnvelope(raw,request.headers,env,fetcher,now);
}
async function consumeEnvelope(raw,headers,env,fetcher,now) {
  if(!await verifyEnvelope(env.WEBHOOK_SECRET,headers,raw,now())) return err(401,'Подпись вебхука не прошла проверку.');
  let event;
  try {event=JSON.parse(raw);}catch{return err(400,'Некорректный JSON.');}
  if(event?.type!=='lead.created'||typeof event.id!=='string'||!UUID.test(event.id)||Object.keys(event).sort().join(',')!=='id,type')
    return err(400,'Неизвестный тип события или формат события.');
  const id=event.id;
  const claim=await env.DB.prepare("UPDATE leads SET status='processing' WHERE id=? AND status='queued'").bind(id).run();
  if(!isChanged(claim))return reply(200,{received:true,duplicate:true});
  try{
    const row=await env.DB.prepare('SELECT car,visit_window,purpose,intent_hint FROM leads WHERE id=?').bind(id).first();
    if(!row)throw Error('lead_missing');
    const outcome=await reviewLead(env,{car:row.car,window:row.visit_window,purpose:row.purpose,hint:row.intent_hint},fetcher);
    await env.DB.prepare("UPDATE leads SET status='completed',category=?,summary=?,next_step=?,provider=? WHERE id=? AND status='processing'")
      .bind(outcome.category,outcome.summary,outcome.nextStep,outcome.provider,id).run();
    return reply(200,{received:true,duplicate:false});
  }catch(error){
    const tag=/^model_failed:([a-z0-9_]{2,48})$/i.exec(error?.message||'')?.[1]||'unknown';
    await env.DB.prepare("UPDATE leads SET status='failed',summary=? WHERE id=? AND status='processing'").bind('Сбой модели ('+tag+').',id).run();
    return reply(502,{received:true,error:'Агент не завершил обработку.'});
  }
}
async function submit(request,env,ctx,fetcher,now) {
  const u=new URL(request.url);
  const origin=request.headers.get('origin');
  if(origin&&origin!==u.origin)return err(403,'Внешний источник запроса не разрешён.');
  if(!env.DB||!hasSecret(env)||!ctx?.waitUntil) return err(503,'Приём заявок временно недоступен.');
  if(!jsonType(request))return err(415,'Ожидается JSON.');
  let raw;
  try{raw=await limitedText(request);}catch{return err(413,'Тело запроса слишком большое или не UTF-8.');}
  let data;
  try{data=JSON.parse(raw);}catch{return err(400,'Некорректный JSON.');}
  const lead=parseLead(data);
  if(!lead)return err(400,'Проверьте параметры заявки и длину комментария (до 300 символов).');
  const at=now();
  const client=await keyedHash(env.WEBHOOK_SECRET,'rate-v1.'+Math.floor(at/DAY)+'.'+scopeIP(request));
  const day=Math.floor(at/DAY)*DAY;
  const id=crypto.randomUUID();
  const row=await env.DB.prepare(`INSERT INTO leads (id,created_at,client_scope,car,visit_window,purpose,intent_hint,injection,status)
    SELECT ?,?,?,?,?,?,?,?,'queued'
    WHERE (SELECT COUNT(*) FROM leads WHERE created_at>=?) < ?
    AND (SELECT COUNT(*) FROM leads WHERE client_scope=? AND created_at>=?) < ?
    AND (SELECT COUNT(*) FROM leads WHERE client_scope=? AND created_at>=?) < ?`)
    .bind(id,at,client,lead.car,lead.window,lead.purpose,lead.hint,lead.injection?1:0,
          day,boundedInt(env.DAILY_LIMIT,30,200),client,day,boundedInt(env.CLIENT_DAILY_LIMIT,12,30),
          client,at-60_000,boundedInt(env.CLIENT_MINUTE_LIMIT,4,10)).run();
  if(!isChanged(row))return err(429,'Лимит учебных заявок исчерпан. Попробуйте позже.');
  ctx.waitUntil(sendWebhook(env,u.origin,id,fetcher,now));
  return reply(202,{id,status:'queued'});
}
async function feed(env) {
  if(!env.DB)return err(503,'Лента временно недоступна.');
  const {results}=await env.DB.prepare(`SELECT id, created_at, car, visit_window, purpose, status, category, summary,
    next_step, injection, provider FROM leads ORDER BY created_at DESC LIMIT 20`).all();
  return reply(200,{items:results.map(r=>({id:r.id,createdAt:new Date(r.created_at).toISOString(),
    car:r.car,window:r.visit_window,purpose:r.purpose,status:r.status,
    category:r.category||null,summary:r.summary||null,nextStep:r.next_step||null,injection:Boolean(r.injection),provider:r.provider||null}))});
}
export function createWorker({fetcher=(input,init)=>globalThis.fetch(input,init),now=()=>Date.now()}={}) {
  return {async fetch(request,env,ctx){
    const u=new URL(request.url);
    try{
      if(u.pathname==='/api/leads')return request.method==='POST'?await submit(request,env,ctx,fetcher,now):reply(405,{error:'Метод не поддерживается.'},{allow:'POST'});
      if(u.pathname==='/api/webhook')return request.method==='POST'?await receiveWebhook(request,env,fetcher,now):reply(405,{error:'Метод не поддерживается.'},{allow:'POST'});
      if(u.pathname==='/api/feed')return request.method==='GET'?await feed(env):reply(405,{error:'Метод не поддерживается.'},{allow:'GET'});
      if(u.pathname.startsWith('/api/'))return err(404,'Маршрут не найден.');
      if(env.ASSETS?.fetch && ['GET','HEAD'].includes(request.method))return await env.ASSETS.fetch(request);
      return err(404,'Страница не найдена.');
    }catch{ return err(500,'Не удалось завершить запрос.');}
  }};
}
export default createWorker();
