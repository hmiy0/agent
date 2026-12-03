import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createWorker} from './worker.mjs';

export async function makeLocalDB(path=':memory:') {
  const instance=new DatabaseSync(path);
  instance.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  let p;
  return {close(){instance.close();}, prepare(sql){
    p=instance.prepare(sql);
    const statement=p;
    function bind(...args) {
      return {
        async first(){return statement.get(...args)||null;},
        async all(){return {results:statement.all(...args)};},
        async run(){return {meta:{changes:Number(statement.run(...args).changes)}};},
      };
    }
    return Object.assign(bind(),{bind});
  }};
}
export async function startLocal(opts={}) {
  const worker=opts.worker||createWorker();
  const DB=opts.DB||await makeLocalDB(opts.dbPath);
  const runs=new Set();
  const env={...opts.env,DB,ASSETS:{async fetch(req){
    const files=new Map([['/',['index.html','text/html']],['/index.html',['index.html','text/html']],['/styles.css',['styles.css','text/css']],['/main.js',['main.js','application/javascript']]]);
    const entry=files.get(new URL(req.url).pathname);
    if(!entry)return new Response('Not found',{status:404});
    try{
      const data=await readFile(new URL('../public/'+entry[0],import.meta.url));
      return new Response(req.method==='HEAD'?null:data,{headers:{'content-type':entry[1]+'; charset=utf-8','x-content-type-options':'nosniff'}});
    }catch{ return new Response('Not found',{status:404}); }
  }}};
  let origin;
  const server=createServer(async (req,res)=>{
    try{
      const reqHeaders=new Headers();
      for(const [k,v] of Object.entries(req.headers)){
        if(typeof v==='string')reqHeaders.set(k,v);
        else if(v)reqHeaders.set(k,v.join(', '));
      }
      const method=req.method;
      const withBody=!['GET','HEAD'].includes(method);
      const full=new URL(req.url,origin);
      if(full.origin!==origin){res.writeHead(400);res.end();return;}
      const request=new Request(full,{method,headers:reqHeaders,...(withBody?{body:Readable.toWeb(req),duplex:'half'}:{})});
      const response=await worker.fetch(request,env,{waitUntil(p){
        runs.add(p);p.catch(()=>{}).finally(()=>runs.delete(p));
      }});
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { if(!res.headersSent)res.writeHead(500);res.end(); }
  });
  const hostname=opts.hostname||'127.0.0.1';
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(opts.port??0,hostname,ok);});
  const port=server.address().port;
  origin='http://127.0.0.1:'+port;
  if(opts.loopback) env.WH_ENDPOINT=origin+'/api/webhook';
  return {origin,env,server,async finish(){
    while(runs.size)await Promise.allSettled([...runs]);
  }, async close(){
    await this.finish();
    await new Promise((ok,err)=>server.close(e=>e?err(e):ok()));
    if(!opts.DB)DB.close();
  }};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const env={...process.env, WEBHOOK_SECRET:process.env.WEBHOOK_SECRET||randomBytes(32).toString('hex')};
  const svc=await startLocal({env,loopback:!env.WH_ENDPOINT,port:Number(process.env.PORT||3000),dbPath:process.env.DB_PATH||':memory:'});
  console.log('Локальный деморежим:',svc.origin,env.YANDEX_API_KEY||env.YANDEX_PROXY_URL?'Yandex configured':'без Yandex; используется локальная демонстрация правил');
  let closing=false;
  async function stop(){if(closing)return;closing=true;await svc.close();}
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
