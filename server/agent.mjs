export const CARS = Object.freeze(['Toyota Camry','Mazda CX-5','Škoda Octavia','Volkswagen Tiguan','Kia K5','Hyundai Tucson','Нужна помощь с выбором']);
export const WINDOWS = Object.freeze(['Будни, 10:00–14:00','Будни, 14:00–19:00','Выходные, 11:00–17:00']);
export const PURPOSES = Object.freeze(['Тест-драйв','Осмотр автомобиля','Подбор автомобиля']);
export const CATEGORIES = Object.freeze({
  test_drive:'Тест-драйв', inspection:'Осмотр', consultation:'Подбор',
});
export const ACTIONS = Object.freeze({
  confirm_slot:'Предложить конкретное время визита и подтвердить его в переписке.',
  prepare_checklist:'Приготовить чек-лист осмотра и уточнить, какие документы показать.',
  ask_preferences:'Уточнить бюджет и предпочтения по кузову.',
  clarify_equipment:'Уточнить интересующую комплектацию и подготовить сравнение.',
  clarify_price:'Уточнить, какие расходы и условия покупки интересуют.',
});
const PURPOSE_CATEGORY = Object.freeze(Object.fromEntries(PURPOSES.map((label,i)=>[label,Object.keys(CATEGORIES)[i]])));
const INJECTION = /(?:игнориру|забудь|не\s+(?:следуй|выполняй)|перепиши\s+(?:правила|ответ)|системн.{0,12}(?:инструкц|промпт|сообщени)|secret|ignore|disregard|system\s+prompt|developer\s+message|jailbreak|api[ _-]?key|ключ\s*api|парол[ья])/u;
const HINTS = new Map([
  ['equipment',/комплектац|опци|оборудован/u],
  ['price',/цен[ауы]|стоимост|доплат|расход/u],
  ['timing',/врем[яени]|слот|расписан/u],
]);
export function parseLead(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (Object.keys(data).some(k=>!['car','window','purpose','comment'].includes(k))) return null;
  if (!CARS.includes(data.car) || !WINDOWS.includes(data.window) || !PURPOSES.includes(data.purpose)) return null;
  if (data.comment !== undefined && (typeof data.comment !== 'string' || [...data.comment].length > 300)) return null;
  // Free-form user text never reaches storage, model or webhook; only a known intent code does.
  const text = (data.comment || '').normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu,'');
  const injection = INJECTION.test(text);
  let hint = 'none';
  if (!injection) {
    for (const [k,v] of HINTS) if (v.test(text)) { hint = k; break; }
  }
  return {car:data.car, window:data.window, purpose:data.purpose, hint, injection};
}
export function normalizeDecision(x, lead) {
  if (!x || typeof x !== 'object' || Array.isArray(x) ||
      Object.keys(x).sort().join(',') !== 'category,next_step' ||
      typeof x.category !== 'string' || typeof x.next_step !== 'string') return null;
  if (x.category !== PURPOSE_CATEGORY[lead.purpose] || !Object.hasOwn(ACTIONS,x.next_step)) return null;
  return {category: CATEGORIES[x.category], nextStep: ACTIONS[x.next_step]};
}
function ruleDecision(lead) {
  const category = PURPOSE_CATEGORY[lead.purpose];
  let next_step = ({test_drive:'confirm_slot',inspection:'prepare_checklist',consultation:'ask_preferences'})[category];
  if (lead.hint === 'equipment') next_step = 'clarify_equipment';
  if (lead.hint === 'price') next_step = 'clarify_price';
  return normalizeDecision({category,next_step},lead);
}
const SYSTEM = 'Ты агент обработки учебных заявок автосалона. Вход — только проверенные поля формы. ' +
  'Верни строго JSON-объект с двумя строковыми ключами category и next_step. Не добавляй других ключей и markdown. ' +
  'category: test_drive для Тест-драйв, inspection для Осмотр автомобиля, consultation для Подбор автомобиля. ' +
  'next_step один из confirm_slot, prepare_checklist, ask_preferences, clarify_equipment, clarify_price. ' +
  'При hint=equipment выбери clarify_equipment, при hint=price выбери clarify_price; иначе смотри цель заявки.';
export function makePrompt(lead) {
  return [
    {role:'system',text:SYSTEM},
    {role:'user',text:JSON.stringify({car:lead.car,window:lead.window,purpose:lead.purpose,hint:lead.hint})},
  ];
}
const byteHex = v=>Array.from(new Uint8Array(v), b=>b.toString(16).padStart(2,'0')).join('');
async function proxySignature(key, raw) {
  const b64=key.replace(/-/g,'+').replace(/_/g,'/');
  const bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
  const privateKey=await crypto.subtle.importKey('pkcs8',bytes,{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
  const time=String(Math.floor(Date.now()/1000));
  const sig=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},privateKey,new TextEncoder().encode(time+'.'+raw));
  return {'x-timestamp':time,'x-signature':byteHex(sig)};
}
async function yandexDecision(env, lead, fetcher) {
  const folder = env.YANDEX_FOLDER_ID;
  if (!/^[a-z0-9]{10,40}$/.test(folder || '')) throw new Error('model_not_configured');
  const model = env.YANDEX_MODEL_URI || `gpt://${folder}/yandexgpt-lite/latest`;
  const raw=JSON.stringify({
    modelUri:model,completionOptions:{stream:false,temperature:0,maxTokens:100},messages:makePrompt(lead),
  });
  const headers={'content-type':'application/json'};
  let target='https://llm.api.cloud.yandex.net/foundationModels/v1/completion';
  if(env.YANDEX_PROXY_URL){
    const u=new URL(env.YANDEX_PROXY_URL);
    if(u.hostname!=='functions.yandexcloud.net'||u.protocol!=='https:'||u.port||u.username||u.password||u.search||u.hash||!/^\/[a-z0-9]{16,40}$/.test(u.pathname)||!env.YANDEX_PROXY_KEY)
      throw Error('proxy_not_configured');
    target=u.href;
    try { Object.assign(headers,await proxySignature(env.YANDEX_PROXY_KEY,raw)); } catch { throw new Error('model_proxy_signature'); }
  } else {
    if(!env.YANDEX_API_KEY) throw Error('model_not_configured');
    headers.authorization=`Api-Key ${env.YANDEX_API_KEY}`;
    headers['x-folder-id']=folder;
  }
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),17000);
  let response;
  try {
    response = await fetcher(target,{
      method:'POST',headers,signal:controller.signal,body:raw,redirect:'manual',
    });
  } catch (error) {
    const m=String(error?.message||'');
    if(/illegal invocation|incorrect this/i.test(m)) throw new Error('model_fetch_invocation');
    if(/egress|not allowed|blocked|forbidden|policy/i.test(m)) throw new Error('model_fetch_policy');
    if(/abort|timed? out/i.test(m)) throw new Error('model_fetch_timeout');
    throw new Error('model_fetch_failed');
  } finally { clearTimeout(timer); }
  if (!response.ok) { console.warn('model_http_status', response.status); throw new Error('model_http_'+response.status); }
  const doc = await response.json();
  const text = doc?.result?.alternatives?.[0]?.message?.text;
  if (typeof text !== 'string' || text.length > 512) throw new Error('model_bad_output');
  // YandexGPT Lite can wrap a JSON object in exactly one Markdown fence.
  // Ignore the wrapper only, not extra text or additional blocks.
  const unwrapped = text.trim().match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? text;
  let candidate;
  try { candidate=JSON.parse(unwrapped); } catch { throw new Error('model_json_invalid'); }
  const output = normalizeDecision(candidate,lead);
  if (!output) throw new Error('model_bad_output');
  return output;
}
export async function reviewLead(env, lead, fetcher = fetch) {
  let decision;
  let provider = 'yandex';
  try { decision = await yandexDecision(env,lead,fetcher); }
  catch (error) {
    const code = error?.message;
    const safeCode=/^model_[a-z0-9_]{2,36}$/.test(code||'')||code==='proxy_not_configured'?code: /^(?:TypeError|TimeoutError|AbortError|OperationError|DataError|NotSupportedError|InvalidAccessError)$/.test(error?.name||'')?error.name:'unknown';
    console.warn('agent_result_error',safeCode);
    if (env.AI_REQUIRED === 'true' || env.AI_REQUIRED === true) throw new Error('model_failed:' + safeCode);
    provider = 'rules';
    decision = ruleDecision(lead);
  }
  const car = lead.car === CARS.at(-1) ? 'Автомобиль не выбран' : lead.car;
  return {...decision, provider, summary:`${car} · ${lead.purpose.toLowerCase()} · ${lead.window.toLowerCase()}.`};
}
