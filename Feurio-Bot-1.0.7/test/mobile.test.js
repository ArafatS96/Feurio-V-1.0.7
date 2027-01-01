import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/storage.js';
import {Bot} from '../src/bot.js';
import {Mobile} from '../src/mobile.js';
import {healthServer} from '../src/http.js';
const owner='100000000000000000',guild='200000000000000000',channel='300000000000000000',me='400000000000000000',other='500000000000000000',mid='600000000000000000';
test('obsolete actions cannot look up a channel or change its messages',async t=>{
 const {connect,call,mobile,api,sent}=await setup(t);
 await connect();
 mobile.admin=async()=>true;
 const calls=[];
 api.send=async(...args)=>calls.push(args);
 for(const body of [{},{channel,id:mid,body:'Example'}])
  assert.equal((await call('obsolete',body)).status,400);
 assert.deepEqual(calls,[]);
 assert.deepEqual(sent,[]);
});
test('scheduled posts send once, support cancellation, reject mass pings and expire late jobs',async t=>{
 const {call,connect,mobile,sent}=await setup(t);await connect();
 const p={channel,nonce:'a'.repeat(20),body:'Launch',due:Date.now()+120000};
 assert.equal((await call('post',{...p,everyone:true})).status,400);
 assert.equal((await call('post',p)).body.scheduled,true);
 assert.equal((await call('cancelJob',{n:p.nonce})).status,200);
 assert.equal((await call('state')).body.jobs.length,0);
 await call('post',p);mobile.tick(p.due-5000);assert.equal(sent.length,0);
 mobile.tick(p.due);await mobile.working;mobile.tick(p.due+5000);assert.equal(sent.length,1);
 assert.equal((await call('state')).body.jobs[0].status,'Sent');
 await call('post',{...p,nonce:'b'.repeat(20)});mobile.tick(p.due+4000000);assert.equal(sent.length,1);
 assert.ok((await call('state')).body.jobs.some(j=>j.status==='Expired'))
});
async function setup(t){
 const store=new Store(':memory:',guild),sent=[];
 const fake={id:mid,content:'hello',author:{id:me,username:'Feurio',bot:true}};
 const ch={id:channel,guild_id:guild,name:'general',type:0};
 const api={post:async(...a)=>{sent.push(a);return {...fake,content:a[1].content}},send:async(m,p,v)=>{
  if(p==='/guilds/'+guild)return {id:guild,owner_id:other};
  if(p.endsWith('/members/'+owner))return {user:{id:owner},roles:[]};
  if(p==='/channels/'+channel)return ch;
  if(p==='/channels/'+other)return {...ch,guild_id:other};
  if(p.endsWith('/roles'))return [{id:guild,permissions:'68608'}];
  if(p.endsWith('/members/'+me))return {user:{id:me},roles:[]};
  if(p.endsWith('/channels'))return [ch,{...ch,id:other,permission_overwrites:[{type:0,id:guild,deny:'1024',allow:'0'}]}];
  if(p.includes('/messages?'))return [fake];
  if(p.endsWith('/messages/'+mid))return fake;
  if(m==='PUT')return v;
  throw Error('Unexpected route '+p);
 }};
 const b=new Bot(store,api,{online:true});b.userId=me;b.ready=true;
 const mobile=b.mobile=new Mobile(b,owner),s=healthServer(mobile);await new Promise(r=>s.listen(0,'127.0.0.1',r));
 t.after(()=>{s.closeAllConnections();s.close();store.close()});
 let cookie='';
 async function call(route,body={},headers={}){
  const res=await fetch('http://127.0.0.1:'+s.address().port+'/mobile/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Feurio':'1',cookie,...headers},body:JSON.stringify(body)});
  if(res.headers.has('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
  return {status:res.status,body:await res.json(),cookie}
 }
 const issue=async(uid=owner,action='pair',permissions='8')=>b.route({type:2,guild_id:guild,member:{user:{id:uid},permissions},data:{name:'mobile',options:[{name:action}]}});
 const code=async()=> (await issue()).match(/[0-9A-F]{12}/)[0];
 const connect=async()=>{const x=await call('pair',{code:await code()});assert.equal(x.status,200);return x.cookie};
 return {code,issue,call,connect,mobile,b,sent,api,store,ch}
}
test('mobile command registration is guild scoped and opt-in',async t=>{
 const {b,api}=await setup(t);b.app=me;let list;
 api.send=async(method,path,data)=>{assert.equal(method,'PUT');assert.equal(path,'/applications/'+me+'/guilds/'+guild+'/commands');list=data};
 await b.register();const m=list.find(x=>x.name==='mobile');
 assert.equal(m.default_member_permissions,'8');assert.deepEqual(m.options.map(x=>x.name),['pair','revoke']);
 b.mobile=null;await b.register();assert.ok(!list.some(x=>x.name==='mobile'))
});
test('a removed administrator loses access and future jobs on role updates',async t=>{
 const {connect,mobile,call,store}=await setup(t);await connect();
 await call('post',{channel,body:'Scheduled',due:Date.now()+100000,nonce:'d'.repeat(20)});
 mobile.event('GUILD_MEMBER_UPDATE',{guild_id:guild,user:{id:owner},roles:[]});
 await mobile.checking;
 assert.equal((await call('state')).status,401);
 assert.equal(store.db.prepare('SELECT count(*) AS n FROM mobile_jobs').get().n,0)
});
test('server owner keeps access after restart and a removed owner cannot reuse session',async t=>{
 const {connect,mobile,call,b,api}=await setup(t);await connect();
 const send=api.send;api.send=(m,p,v)=>p==='/guilds/'+guild?{owner_id:owner}:send(m,p,v);
 const restored=new Mobile(b,owner);assert.equal(restored.session.digest,mobile.session.digest);
 assert.equal(await restored.admin(),true);
 mobile.event('GUILD_MEMBER_REMOVE',{guild_id:guild,user:{id:owner}});
 assert.equal((await call('state')).status,401)
});
test('revoke before a queued channel lookup completes prevents sending',async t=>{
 const {connect,mobile,call,api,sent}=await setup(t);await connect();
 const send=api.send;api.send=async(...args)=>{mobile.revoke();return send(...args)};
 const r=await call('post',{channel,body:'Stop',nonce:'1'.repeat(20)});
 assert.notEqual(r.status,200);assert.equal(sent.length,0)
});
test('concurrent pairing cannot use the same code twice',async t=>{
 const {code,call}=await setup(t),c=await code();
 const results=await Promise.all([call('pair',{code:c}),call('pair',{code:c})]);
 assert.deepEqual(results.map(x=>x.status).sort(),[200,401])
});
test('duplicate scheduled request is idempotent, changed payload is rejected',async t=>{
 const {connect,call}=await setup(t);await connect();
 const p={channel,nonce:'7'.repeat(20),due:Date.now()+30000,body:'Only one'};
 for(let i=0;i<2;i++)assert.equal((await call('post',p)).status,200);
 assert.equal((await call('post',{...p,body:'Other'})).status,400);
 assert.equal((await call('state')).body.jobs.length,1)
});
test('invalid attachment, invalid channel and insufficient mass mention permissions never post',async t=>{
 const {call,connect,sent}=await setup(t);await connect();
 const p={channel,body:'@everyone',nonce:'c'.repeat(20)};
 for(const diff of [{file:{name:'empty',data:''}},{channel:'wrong'},{everyone:true},{body:'x'.repeat(2001)}])
  assert.equal((await call('post',{...p,...diff})).status,400);
 assert.equal(sent.length,0)
});
test('ticket chat respects the configured category, staff actions, revision, and closure',async t=>{
 const {call,connect,b,store,api,ch,sent}=await setup(t);await connect();
 const panel='900000000000000000',cat='800000000000000000',player='700000000000000000';
 const config={enabled:true,category:cat,channel:panel,key:'panel',bot:me};
 store.change(c=>{c.tickets=config});
 const ticket=b.tickets.db.create(player,config,{game:'Studio game',platform:'Android',issue:'Help'});
 ticket.channel=channel;ticket.message=mid;b.tickets.db.save(ticket,false);
 Object.assign(ch,{parent_id:cat,permission_overwrites:[{id:guild,type:0,deny:'1024',allow:'0'},{id:player,type:1,allow:'1024',deny:'0'}]});
 const send=api.send;
 api.send=async(m,p,v)=>p==='/channels/'+panel?{id:panel,type:0,parent_id:cat,guild_id:guild}:p==='/channels/'+cat?{id:cat,type:4,guild_id:guild}:send(m,p,v);
 api.edit=async()=>({});
 assert.equal((await call('chat',{channel})).status,200);
 const change=(action,rev)=>call('ticket',{ticket:ticket.id,rev,action,reason:'Player notified'});
 assert.equal((await change('claim',1)).status,200);
 assert.equal((await change('release',1)).status,400);
 assert.equal((await change('confirm-resolve',2)).status,200);
 assert.equal((await call('state')).body.tickets[0].state,'resolved');
 assert.equal((await change('reopen',3)).status,200);
 ch.parent_id=other;
 assert.equal((await call('post',{channel,body:'Private',nonce:'9'.repeat(20)})).status,400);
 assert.equal(sent.length,0)
});
test('start and finish a giveaway using the mobile API',async t=>{
 const {connect,call,api}=await setup(t);await connect();api.edit=async()=>({});
 assert.equal((await call('giveaway',{action:'start',channel,prize:'Game',duration:'24h',winners:1})).status,200);
 assert.equal((await call('state')).body.active,1);
 assert.equal((await call('giveaway',{action:'end',id:mid})).status,200);
 assert.equal((await call('state')).body.active,0)
});
test('mobile access requires exact owner, administrator and private code',async t=>{
 const {issue,call,code}=await setup(t);await assert.rejects(issue(other));await assert.rejects(issue(owner,'pair','32'));
 assert.equal((await call('state')).status,401);const c=await code();
 assert.equal((await call('pair',{code:'wrong'})).status,401);assert.equal((await call('pair',{code:c})).status,200);
 assert.equal((await call('pair',{code:c})).status,401);assert.equal((await call('state',{}, {origin:'https://example.com'})).status,403)
});
test('re-pair and server revoke invalidate previously issued sessions',async t=>{
 const {issue,connect,call}=await setup(t);const old=await connect();await connect();
 assert.equal((await call('state',{}, {cookie:old})).status,401);assert.equal((await call('state')).status,200);
 await issue(owner,'revoke');assert.equal((await call('state')).status,401)
});
test('filters hidden channels, reads messages and refuses other guilds',async t=>{
 const {call,connect,sent}=await setup(t);await connect();
 const list=(await call('channels')).body;assert.equal(list.length,1);assert.ok(list[0].send&&list[0].history);
 assert.equal((await call('chat',{channel})).body[0].body,'hello');
 assert.equal((await call('post',{channel:other,body:'Hello',nonce:'a'.repeat(20)})).status,400);assert.equal(sent.length,0)
});
test('message, attachment, embed, reply and nonce preserved without mass ping permission',async t=>{
 const {call,connect,sent}=await setup(t);await connect();
 const x=await call('post',{channel,body:'@everyone',nonce:'a'.repeat(20),reply:mid,embed:{title:'A',description:'Test',color:0xe4252c},file:{data:'YQ==',name:'a.txt'}});
 assert.equal(x.status,200);assert.equal(sent[0][1].message_reference.message_id,mid);assert.equal(sent[0][1].allowed_mentions,undefined);
 assert.equal(sent[0][3][0].data.size,1);assert.equal(sent[0][2],'a'.repeat(20));assert.ok(x.body.mine)
});
test('welcome and activity update the existing store and validate input',async t=>{
 const {call,connect}=await setup(t);await connect();
 assert.equal((await call('welcome',{enabled:true,style:'custom',text:'Hi {user}'})).status,200);
 assert.equal((await call('presence',{action:'interval',seconds:120})).status,200);
 assert.equal((await call('presence',{action:'interval',seconds:-1})).status,400);
 const x=(await call('state')).body;assert.equal(x.presence.interval,120);assert.equal(x.welcome.template,'Hi {user}')
});
test('pairing expires, logout removes session and arbitrary routes are refused',async t=>{
 const {code,mobile,call,connect}=await setup(t);const c=await code();mobile.pin.until=0;
 assert.equal((await call('pair',{code:c})).status,401);await connect();
 assert.equal((await call('arbitrary',{channel,id:mid})).status,400);
 assert.equal((await call('logout')).status,200);assert.equal((await call('state')).status,401)
});


test('new production origin is accepted and obsolete origin is rejected', async t=>{
 const {call,connect}=await setup(t); await connect();
 assert.equal((await call('state',{}, {origin:'https://feurio-original-alpha.onrender.com'})).status,200);
 assert.equal((await call('state',{}, {origin:'https://feurio-version-1-0-2-wjfk.onrender.com'})).status,403);
 assert.equal((await call('state',{}, {origin:'https://feurio-control.onrender.com'})).status,403);
});
test('mobile and Discord controls both reject the management channel as the default target',async t=>{
 const {connect,store,call}=await setup(t);await connect();
 store.change(c=>{c.channel=channel;c.target=null});
 assert.equal((await call('target',{channel})).status,400);
 assert.equal(store.config().target,null);
});

test('revoke while a scheduled job checks its destination cancels unsent work',async t=>{
 const {mobile,call,connect,sent,api}=await setup(t);await connect();
 const due=Date.now()+30000;
 await call('post',{channel,body:'Pending',due,nonce:'f'.repeat(20)});
 const send=api.send;
 api.send=async(...args)=>{if(args[1]==='/channels/'+channel)mobile.revoke();return send(...args)};
 mobile.tick(due);await mobile.working;
 assert.equal(sent.length,0);
 assert.equal(mobile.db.prepare('SELECT status FROM mobile_jobs').get()?.status,'Cancelled');
});

test('a second role change during administrator verification requires fresh checks',async t=>{
 const {connect,api,mobile}=await setup(t);await connect();
 const orig=api.send;let checks=0;
 api.send=async(...args)=>{
  if(args[1]==='/guilds/'+guild){
   if(++checks===1)mobile.event('GUILD_ROLE_UPDATE',{guild_id:guild});
   return {owner_id:owner};
  }
  return orig(...args)
 };
 mobile.adminUntil=0;
 assert.equal(await mobile.admin(),true);
 assert.equal(checks,2);
});

test('a revoked session cannot start a giveaway while Discord resolves its channel',async t=>{
 const {connect,mobile,api,call,sent}=await setup(t);await connect();
 const send=api.send;
 api.send=async(...args)=>{if(args[1]==='/channels/'+channel)mobile.revoke();return send(...args)};
 const r=await call('giveaway',{action:'start',channel,prize:'Prize',winners:1,duration:'1h'});
 assert.notEqual(r.status,200);
 assert.equal(sent.length,0);
});

test('late role verification cannot return obsolete permissions for subsequent requests',async t=>{
 const {connect,api,mobile}=await setup(t);await connect();
 const orig=api.send;let checks=0;
 api.send=async(...args)=>{
  if(args[1]==='/guilds/'+guild&&++checks===1){
   mobile.event('GUILD_ROLE_UPDATE',{guild_id:guild});
   return {owner_id:owner};
  }
  return orig(...args);
 };
 mobile.adminUntil=0;
 assert.equal(await mobile.admin(),false);
 assert.equal(mobile.session,null);
});

test('a role update before dispatch rechecks the scheduled post without losing it',async t=>{
 const {mobile,call,connect,sent,api}=await setup(t);await connect();
 const due=Date.now()+30000;
 await call('post',{channel,body:'Later',due,nonce:'9'.repeat(20)});
 const send=api.send;let once=true;
 api.send=async(...args)=>{
  if(once&&args[1]==='/channels/'+channel){
   once=false;mobile.event('GUILD_ROLE_UPDATE',{guild_id:guild});
  }
  if(args[1]==='/guilds/'+guild)return {owner_id:owner};
  return send(...args);
 };
 mobile.tick(due);await mobile.working;
 assert.equal(sent.length,0);
 assert.equal(mobile.db.prepare('SELECT status FROM mobile_jobs').get().status,'Pending');
 mobile.tick(due+5000);await mobile.working;
 assert.equal(sent.length,1);
});
