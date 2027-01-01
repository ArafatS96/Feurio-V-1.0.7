import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { healthServer } from '../src/http.js';
import { Gateway } from '../src/discord/gateway.js';
import { Rest } from '../src/discord/rest.js';
import { commands } from '../src/commands.js';
test('mobile mode adds the message content intent and leaves other intents unchanged',t=>{
  class Socket{
    readyState=1;
    send(s){this.frame=JSON.parse(s)}
    close(code){this.readyState=3;this.onclose({code})}
  }
  const gateway=new Gateway('test',()=>{},Socket);
  t.after(()=>gateway.stop());
  gateway.mobile=true;gateway.connect();
  gateway.socket.onmessage({data:JSON.stringify({op:10,d:{heartbeat_interval:40000}})});
  assert.equal(gateway.socket.frame.d.intents,515|32768)
});

test('independent HTTP server responds to GET and HEAD without a Discord session', async t => {
  const server = healthServer();
  t.after(() => server.close());
  server.listen(0,'0.0.0.0');
  await once(server,'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/','/healthz','/healthz?check=true']) {
    const response = await fetch(base+path);
    assert.equal(response.status,200);
    assert.equal(await response.text(),'OK\n');
    assert.equal((await fetch(base+path,{method:'HEAD'})).status,200);
  }
  assert.equal((await fetch(base+'/admin')).status,404);
});

test('Gateway heartbeat, intents and resume use the last dispatch sequence', async t => {
  class Socket {
    readyState = 1;
    frames = [];
    send(s) { this.frames.push(JSON.parse(s)); }
    receive(packet) { this.onmessage({data:JSON.stringify(packet)}); }
    close(code) { this.readyState = 3; this.onclose({code}); }
  }
  const seen = [];
  const gateway = new Gateway('test', event => seen.push(event), Socket);
  t.after(() => gateway.stop());
  gateway.connect();
  const hello = { op:10, d:{ heartbeat_interval:45000 } };
  const first = gateway.socket;
  first.receive(hello);
  assert.equal(first.frames[0].op,2);
  assert.equal(first.frames[0].d.intents,515);
  first.receive({ op:0, t:'READY', s:7, d:{ session_id:'s' } });
  first.receive({ op:1 });
  assert.deepEqual(first.frames.at(-1),{ op:1,d:7 });
  first.receive({ op:11 });
  first.receive({ op:7 });
  assert.equal(gateway.online,false);
  clearTimeout(gateway.retry);
  gateway.connect();
  gateway.socket.receive(hello);
  assert.deepEqual(gateway.socket.frames[0],{ op:6, d:{token:'test',session_id:'s',seq:7} });
  gateway.socket.receive({op:0,t:'RESUMED',s:8,d:{}});
  await setImmediate();
  assert.deepEqual(seen,['READY','RESUMED']);
});

test('rate limited sends respect retry_after, use nonce and suppress implicit pings', async () => {
  const calls = [];
  const api = new Rest('test',async (url,opt) => {
    calls.push({url,opt});
    return calls.length === 1 ? Response.json({retry_after:0.01},{status:429}) : Response.json({id:'ok'});
  });
  const start = Date.now();
  assert.equal((await api.post('1',{content:'@everyone'},'abc')).id,'ok');
  assert.ok(Date.now()-start >= 100);
  assert.equal(calls.length,2);
  assert.equal(calls[0].opt.headers.Authorization,'Bot test');
  assert.deepEqual(JSON.parse(calls[1].opt.body),{
    content:'@everyone',allowed_mentions:{parse:[],replied_user:false},nonce:'abc',enforce_nonce:true
  });
});

test('interaction callback defers privately and edits the correct response without bot credentials', async () => {
  const calls = [];
  const api = new Rest('test',async (url,opt) => {
    assert.equal(opt.headers.Authorization,undefined);
    calls.push([url,JSON.parse(opt.body)]);
    return new Response(null,{status:204});
  });
  const i = { id:'1',application_id:'2',token:'interaction',type:2 };
  await api.respond(i,async () => 'Done');
  assert.deepEqual(calls[0][1],{ type:5,data:{ flags:64 } });
  assert.match(calls[1][0],/webhooks\/2\/interaction\/messages\/@original$/);
  assert.equal(calls[1][1].content,'Done');
  await api.respond({ ...i,type:3,data:{custom_id:'draft:1:0:cancel'} },async () => 'Closed');
  assert.deepEqual(calls[2][1],{type:6});
});

test('only manager commands are registered and required arguments precede optional arguments', () => {
  assert.deepEqual(commands.map(c => c.name),['setup','Prepare announcement','ticket','presence','giveaway']);
  for (const c of commands) {
    assert.equal(c.default_member_permissions,'32');
    for (const sub of c.options ?? []) {
      let optional = false;
      for (const arg of sub.options ?? []) {
        if (!arg.required) optional = true;
        if (optional) assert.equal(arg.required,false);
      }
    }
  }
});

test('A channel creation cooldown lets ticket requests through but keeps the same route in order',async()=>{
  const history=[];
  const first=Promise.withResolvers();
  const api=new Rest('test',async(url,init)=>{
    const name=init.body?JSON.parse(init.body).label:'ticket';
    history.push(name);
    if(history.length===1){
      first.resolve();
      return Response.json({retry_after:0.12},{status:429});
    }
    return Response.json({id:'ok'});
  });
  const path='/guilds/123/channels';
  const post=api.send('POST',path,{label:'first'});
  await first.promise;
  await Promise.all([post,api.send('POST',path,{label:'second'}),api.send('GET','/channels/321')]);
  assert.deepEqual(history,['first','ticket','first','second']);
});

test('a global rate limit still pauses independent API routes',async()=>{
  const history=[];
  const api=new Rest('test',async()=>{
    history.push(Date.now());
    if(history.length===1) return Response.json({retry_after:0.08},{status:429,headers:{'x-ratelimit-global':'true'}});
    return Response.json({ok:true});
  });
  const one=api.send('GET','/guilds/123/channels');
  await setImmediate();
  await Promise.all([one,api.send('GET','/channels/321')]);
  assert.equal(history.length,3);
  assert.ok(history[1]-history[0]>=150);
});

test('a slow upload does not block channel verification and failed calls release the queue',async()=>{
  const release=Promise.withResolvers();
  const started=Promise.withResolvers();
  const api=new Rest('test',async(url,init)=>{
    if(init.method==='POST'){
      started.resolve();
      await release.promise;
      return Response.json({code:50013},{status:403});
    }
    return Response.json({ok:true});
  });
  const failed=assert.rejects(api.send('POST','/channels/123/messages',{}),e=>e.status===403);
  await started.promise;
  try {assert.ok((await api.send('GET','/channels/321')).ok);}
  finally {release.resolve();}
  await failed;
  assert.ok((await api.send('GET','/channels/321')).ok);
});

test('gateway does not create duplicate sessions and malformed frames trigger a safe reconnect', t=>{
  let sockets=0;
  class Socket {
    readyState=1;
    constructor(){sockets++;}
    close(){this.readyState=3;}
  }
  const g=new Gateway('fake',()=>{},Socket);
  t.after(()=>g.stop());
  g.connect();g.connect();
  assert.equal(sockets,1);
  g.socket.onmessage({data:'null'});
  assert.equal(g.socket,null);
  g.connect();
  g.socket.onmessage({data:JSON.stringify({op:10,d:{heartbeat_interval:0}})});
  assert.equal(g.socket,null);
});
