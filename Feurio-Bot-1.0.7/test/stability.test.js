import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Gateway } from '../src/discord/gateway.js';
import { healthServer } from '../src/http.js';
import { Store } from '../src/storage.js';
import { Bot } from '../src/bot.js';
import { Mobile } from '../src/mobile.js';
import { maintain, sql } from '../src/resources.js';

const guild='100000000000000000', owner='200000000000000000';
const cookie='__Host-feurio=fixture';
function fixture(t) {
  const store=new Store(':memory:',guild);
  const bot=new Bot(store,{}, {online:true,send:()=>true});
  bot.ready=true;
  const mobile=bot.mobile=new Mobile(bot,owner);
  mobile.session={digest:createHash('sha256').update('fixture').digest('hex'),expires:Date.now()+500000};
  mobile.admin=async()=>true;
  t.after(()=>{mobile.endStreams();store.close()});
  return mobile;
}
test('a fresh connection and reconnect only register the supported server commands',async t=>{
  const bot=fixture(t).bot,calls=[];
  bot.api.send=async(method,path,payload)=>{
    calls.push([method,path,payload?.map?.(x=>x.name)]);
    return [];
  };
  for(let i=0;i<2;i++){
    bot.event('READY',{application:{id:owner},user:{id:owner},guilds:[{id:guild}]});
    bot.event('GUILD_CREATE',{id:guild,name:'Test',member_count:8});
    for(const offset of [0,1000,61000,301000]){
      bot.tick(Date.now()+offset);
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.deepEqual(calls.splice(0),[['PUT','/applications/'+owner+'/guilds/'+guild+'/commands',
      ['setup','Prepare announcement','ticket','presence','giveaway','mobile']]]);
    bot.event('GUILD_DELETE',{id:guild,unavailable:true});
  }
});
class ResponseStub extends EventEmitter {
  setHeader(){}
  writeHead(code){this.code=code;this.headersSent=true}
  write(){return true}
  end(body){this.body=body;this.writableEnded=true;this.emit('finish')}
}
const events=()=>({url:'/mobile/events',method:'GET',headers:{cookie}});

test('disconnect during a pending administrator check leaves no streams or timers',async t=>{
  const m=fixture(t),held=Promise.withResolvers(),calls=[];
  m.admin=()=>held.promise;
  const timers=()=>process.getActiveResourcesInfo().filter(k=>k==='Timeout').length;
  const initial=timers();
  for(let i=0;i<50;i++){
    const res=new ResponseStub();
    calls.push(m.http(events(),res));
    res.destroyed=true;res.emit('close');
  }
  held.resolve(true);
  await Promise.all(calls);
  assert.equal(m.clients.size,0);
  assert.ok(timers()<=initial);
  assert.equal(m.inflight,0);
});

test('reconnects retain at most three streams, then revoke closes all',async t=>{
  const m=fixture(t),responses=[];
  for(let i=0;i<40;i++){
    const res=new ResponseStub();responses.push(res);
    await m.http(events(),res);
    assert.ok(m.clients.size<=3);
  }
  assert.equal(m.clients.size,3);
  assert.ok(responses.slice(0,-3).every(r=>r.writableEnded));
  m.revoke();
  assert.equal(m.clients.size,0);
  assert.ok(responses.slice(-3).every(r=>r.body.includes('revoked')));
});

test('GET and HEAD report liveness independently of gateway and guild state',async t=>{
  const m=fixture(t),server=healthServer(m);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections()});
  const base='http://127.0.0.1:'+server.address().port;
  for(const [socket,guildReady,status] of [[false,true,503],[true,false,503],[true,true,200],[false,true,503]]){
    m.bot.gateway.online=socket;m.bot.ready=guildReady;
    for(const method of ['GET','HEAD']){
      for(const [path,code] of [['/healthz',200],['/readyz',status]]){
        const r=await fetch(base+path,{method});
        assert.equal(r.status,code);await r.text();
      }
    }
  }
});

test('large upload slots are released after success and invalid input',async t=>{
  const m=fixture(t),held=Promise.withResolvers(),entered=Promise.withResolvers();
  const post=async raw=>{
    const req=Object.assign(Readable.from([Buffer.from(raw)]),{url:'/mobile/post',method:'POST',
      headers:{cookie,'x-feurio':'1','content-type':'application/json','content-length':String(Buffer.byteLength(raw))}});
    const res=new ResponseStub();
    await m.http(req,res);return res.code;
  };
  m.run=async()=>{entered.resolve();await held.promise};
  const raw=JSON.stringify({data:'a'.repeat(70000)});
  const first=post(raw);
  await Promise.race([entered.promise,first.then(code=>assert.fail('Early status '+code))]);
  assert.equal(await post(raw),429);
  held.resolve();
  assert.equal(await first,200);
  assert.equal(await post(raw.slice(1)),400);
  assert.equal(m.uploading,false);
  assert.equal(m.inflight,0);
});

test('maintenance frees expired state under pressure and preserves scheduled posts',t=>{
  const m=fixture(t),b=m.bot,now=Date.now();
  b.welcome.recent.add('new:'+now);b.welcome.recent.add('old:'+(now-610000));
  b.giveaways.retry.set('old',now-1);b.giveaways.retry.set('new',now+10000);
  m.pin={until:now-1};m.session.expires=now-1;
  m.db.prepare("INSERT INTO mobile_jobs VALUES(?,?,?,?,?,'Pending')").run(guild,owner,'scheduled',now+200000,'{}');
  maintain(b,now,true);
  assert.equal(m.pin,null);assert.equal(m.session,null);
  assert.deepEqual([...b.welcome.recent],['new:'+now]);
  assert.deepEqual([...b.giveaways.retry.keys()],['new']);
  assert.equal(m.db.prepare('SELECT n FROM mobile_jobs').get().n,'scheduled');
});

test('SQL cache evicts old statements and repeat dashboard reads see fresh data',t=>{
  const m=fixture(t),stmt=sql(m.db,'SELECT 42');
  for(let i=100;i<200;i++)sql(m.db,'SELECT '+i);
  assert.notEqual(stmt,sql(m.db,'SELECT 42'));
  const prepare=m.db.prepare.bind(m.db);
  let prepared=0;m.db.prepare=(...args)=>{prepared++;return prepare(...args)};
  assert.equal(m.state().open,0);
  for(let i=0;i<100;i++)m.state();
  assert.ok(prepared<=6);
  m.bot.tickets.db.create(owner,{category:guild},{issue:'test',game:'Game',platform:'Android'});
  assert.equal(m.state().open,1);
  assert.equal(m.state().tickets[0].issue,'test');
});

test('socket creation and write failures schedule one retry and stop clears it',t=>{
  let attempts=0;
  class Socket {
    readyState=1;
    constructor(){if(!attempts++)throw Error('temporary')}
    send(){throw Error('unavailable')}
    close(){throw Error('already closed')}
  }
  const gw=new Gateway('fixture',()=>{},Socket);
  t.after(()=>gw.stop());
  gw.connect();assert.ok(gw.retry);
  const retry=gw.retry;
  gw.connect();assert.ok(gw.socket);
  assert.equal(gw.send(1,null),false);
  assert.equal(gw.online,false);assert.equal(gw.socket,null);
  assert.notEqual(gw.retry,retry);
  gw.stop();gw.connect();
  assert.equal(attempts,2);
});

test('a large giveaway retains distinct winner sets across draws',t=>{
  const m=fixture(t),s=m.bot.store,id='300000000000000000';
  s.create(id,guild,'Prize',20,Date.now()+1000000);
  const insert=s.db.prepare('INSERT INTO entries VALUES(?,?)');
  s.transaction(()=>{for(let i=0;i<10000;i++)insert.run(id,String(100000000000000000n+BigInt(i)))});
  const first=s.finish(id,'end'),second=s.finish(id,'reroll');
  assert.equal(first.length,20);assert.equal(second.length,20);
  assert.equal(new Set([...first,...second]).size,40);
});

test('a revoked request waiting for a Discord REST slot is never dispatched', async()=>{
 const {Rest}=await import('../src/discord/rest.js');
 const gate=Promise.withResolvers(),started=Promise.withResolvers();
 let active=true,calls=0;
 const rest=new Rest('fixture',async()=>{
   calls++;started.resolve();await gate.promise;
   return Response.json({id:'test'});
 });
 const first=rest.post(guild,{content:'A'},'one');
 await started.promise;
 const second=rest.post(guild,{content:'B'},'two',undefined,()=>active);
 active=false;gate.resolve();await first;
 await assert.rejects(second,/Authorization changed/);
 assert.equal(calls,1);
});

test('mobile state reports the runtime budget with a numeric memory reading',t=>{
 const m=fixture(t),state=m.state();
 assert.ok(Number.isFinite(state.memory)&&state.memory>0);
 assert.ok(Number.isFinite(state.budget)&&state.budget>0);
 assert.equal(typeof state.pressure,'boolean');
});

test('maintenance expires inactive drafts without a sweep on every scheduler tick',t=>{
 const m=fixture(t),b=m.bot;
 b.gateway.online=false;
 b.drafts.drafts.set('old',{until:0});b.drafts.drafts.set('current',{until:Date.now()+60000});
 let calls=0;const sweep=b.drafts.sweep.bind(b.drafts);
 b.drafts.sweep=()=>{calls++;sweep()};
 for(let i=0;i<30;i++)b.tick();
 assert.equal(calls,0);
 maintain(b);
 assert.equal(calls,1);assert.deepEqual([...b.drafts.drafts.keys()],['current']);
});

test('live heartbeats stop on expiry and release stream listeners',async t=>{
 const m=fixture(t),res=new ResponseStub(),writes=[];
 t.mock.timers.enable({apis:['setTimeout']});
 res.write=s=>writes.push(s);
 await m.http(events(),res);
 t.mock.timers.tick(18001);await Promise.resolve();await Promise.resolve();
 assert.ok(writes.some(s=>s.includes('ping')));
 m.session.expires=0;
 t.mock.timers.tick(18001);
 assert.equal(m.clients.size,0);
 assert.match(res.body,/revoked/);
 assert.equal(res.listenerCount('error'),0);
});

test('one channel refresh covers an event burst and blocked phones do not queue more output',async t=>{
 const m=fixture(t),res=new ResponseStub(),writes=[];
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
 res.write=s=>writes.push(s);res.destroy=()=>{res.destroyed=true};
 await m.http(events(),res);
 for(let i=0;i<300;i++)m.event('CHANNEL_UPDATE',{guild_id:guild});
 t.mock.timers.tick(405);
 assert.equal(writes.filter(s=>s.includes('"channel":null')).length,1);
 m.event('MESSAGE_CREATE',{guild_id:guild,channel_id:owner});
 assert.ok(writes.at(-1).includes(owner));
 res.writableNeedDrain=true;
 m.feed.notify(owner);
 const queued=writes.length;
 t.mock.timers.tick(31000);
 m.feed.notify(owner);
 assert.equal(writes.length,queued);
 assert.equal(res.destroyed,true);
 assert.equal(m.clients.size,0);
});

test('a failing mobile route returns a generic error and HTTP stays available',async t=>{
 const server=healthServer({http:async()=>{throw Error('private fixture')}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>{server.close();server.closeAllConnections()});
 const base='http://127.0.0.1:'+server.address().port;
 const r=await fetch(base+'/mobile/state');
 assert.equal(r.status,500);
 assert.doesNotMatch(await r.text(),/private fixture/);
 assert.equal((await fetch(base+'/healthz')).status,200);
});
