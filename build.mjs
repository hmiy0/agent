import {readFile,mkdir,writeFile,copyFile} from 'node:fs/promises';
const text=async f=>readFile(new URL(f,import.meta.url),'utf8');
const parts=await Promise.all(['server/agent.mjs','server/signing.mjs','server/worker.mjs'].map(text));
const bundle=parts.map(s=>s.replace(/^import [^\n]*\n/gm,'').replace(/^export (?=(?:async )?(?:function|const) )/gm,'')).join('\n\n');
const assets=Object.fromEntries(await Promise.all([['/','index.html','text/html'],['/styles.css','styles.css','text/css'],['/main.js','main.js','application/javascript']].map(async([path,name,type])=>[path,{type,body:await text('public/'+name)}])));
const response=`const motorikaStatic = ${JSON.stringify(assets)};
const motorikaRouter = createWorker();
export default {
  fetch(request,env,ctx){
    const path=new URL(request.url).pathname;
    const asset=Object.hasOwn(motorikaStatic,path)?motorikaStatic[path]:null;
    if(asset&&(request.method==='GET'||request.method==='HEAD')){
      return new Response(request.method==='HEAD'?null:asset.body,{headers:{'Content-Type':asset.type+'; charset=utf-8','Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-cache'}});
    }
    return motorikaRouter.fetch(request,env,ctx);
  }
};`;
const root=new URL('dist/',import.meta.url);
for(const p of ['.openai/','server/','drizzle/meta/'])await mkdir(new URL(p,root),{recursive:true});
await writeFile(new URL('server/index.js',root),bundle.replace(/\bexport default createWorker\(\);/,'')+'\n'+response);
await copyFile(new URL('.openai/hosting.json',import.meta.url),new URL('.openai/hosting.json',root));
await copyFile(new URL('server/schema.sql',import.meta.url),new URL('drizzle/0000_motorika.sql',root));
const journal={version:'7',dialect:'sqlite',entries:[{idx:0,version:'6',when:1796316900000,tag:'0000_motorika',breakpoints:false}]};
await writeFile(new URL('drizzle/meta/_journal.json',root),JSON.stringify(journal)+'\n');
