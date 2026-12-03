'use strict';
const {createPublicKey,verify}=require('node:crypto');
const server='https://llm.api.cloud.yandex.net/foundationModels/v1/completion';
const answer=(statusCode,result)=>({statusCode,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'},body:JSON.stringify(result)});
exports.handler=async(event,context)=>{
  const raw=event.isBase64Encoded?Buffer.from(event.body||'','base64').toString('utf8'):event.body||'';
  if(event.httpMethod!=='POST')return answer(405,{error:'post required'});
  if(typeof raw!=='string'||Buffer.byteLength(raw)>4096)return answer(413,{error:'payload too large'});
  const h=Object.fromEntries(Object.entries(event.headers||{}).map(([k,v])=>[k.toLowerCase(),v]));
  const ts=h['x-timestamp'], sig=h['x-signature'];
  if(!/^\d{10}$/.test(ts||'')||Math.abs(Date.now()/1000-Number(ts))>120||!/^[a-f0-9]{128}$/.test(sig||''))return answer(401,{error:'invalid envelope'});
  try {
    const key=createPublicKey({key:Buffer.from(process.env.VERIFY_PUBLIC_KEY,'base64'),format:'der',type:'spki'});
    if(!verify('sha256',Buffer.from(ts+'.'+raw),{key,dsaEncoding:'ieee-p1363'},Buffer.from(sig,'hex')))return answer(401,{error:'invalid envelope'});
    const data=JSON.parse(raw);
    const model='gpt://'+process.env.AI_FOLDER_ID+'/yandexgpt-lite/latest';
    if(data.modelUri!==model||!Array.isArray(data.messages)||data.messages.length!==2||
       data.messages[0]?.role!=='system'||data.messages[1]?.role!=='user'||
       data.messages.some(x=>typeof x.text!=='string'||x.text.length>2600))return answer(400,{error:'invalid agent input'});
    const token=context?.token?.access_token;
    if(!token)return answer(503,{error:'agent identity unavailable'});
    const res=await fetch(server,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','x-folder-id':process.env.AI_FOLDER_ID},
      body:JSON.stringify({modelUri:model,completionOptions:{stream:false,temperature:0,maxTokens:100},messages:data.messages.map(m=>({role:m.role,text:m.text}))}),
      signal:AbortSignal.timeout(10500)});
    if(!res.ok)return answer(502,{error:'model rejected request',providerStatus:res.status});
    const result=await res.json();
    return answer(200,result);
  }catch{return answer(502,{error:'agent could not finish'});}
};
