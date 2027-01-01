import { createServer } from 'node:http';

export function healthServer(mobile,bot=mobile?.bot) {
  const server=createServer({requestTimeout:90000,headersTimeout:10000,keepAliveTimeout:5000},(req,res)=>{
    const path=req.url.split('?')[0];
    if (mobile&&req.url.startsWith('/mobile/')) {
      res.on('error',()=>res.destroy());
      mobile.http(req,res).catch(e=>{
        console.warn('Mobile HTTP exception',e.code||e.name);
        if(!res.destroyed&&!res.headersSent)res.writeHead(500,{'Content-Type':'application/json'}).end('{"error":"Mobile request failed."}');
        else if(!res.destroyed)res.destroy();
      });
      return;
    }
    const read=['GET','HEAD'].includes(req.method);
    const ok=read&&['/','/healthz'].includes(path);
    const ready=read&&path==='/readyz';
    const status=ok?200:ready?(bot?.ready&&bot?.gateway?.online?200:503):404;
    res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
    res.end(status===200?'OK\n':status===503?'Discord unavailable\n':'Not found\n');
  });
  return server;
}
