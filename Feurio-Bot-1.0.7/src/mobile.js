import {sql,busyMemory,limit as memoryLimit,MiB} from './resources.js';
import {LiveFeed} from './live.js';
import { randomBytes, createHash } from 'node:crypto';
import { check, isId, UserError } from './common.js';
import { permissions,textChannel } from './discord/access.js';
const hash=x=>createHash('sha256').update(x).digest('hex');
const cookie='__Host-feurio';
const origin='https://feurio-original-alpha.onrender.com';
const choose=(x,list)=>{check(list.includes(x),'Invalid option.');return x};
function limit(s,max,min=1){check(typeof s==='string'&&s.trim().length>=min&&s.length<=max,'Expected '+min+'–'+max+' characters.');return s.trim()}
function id(x){check(typeof x==='string'&&isId(x),'Invalid Discord ID.');return x}
function msg(m,self){
 return {id:m.id,name:m.author?.global_name||m.author?.username||'Discord',mine:m.author?.id===self,
 bot:!!m.author?.bot,body:m.content||'',time:m.timestamp,edit:!!m.edited_timestamp,
 quote:m.referenced_message?.content?.slice(0,120),attachments:(m.attachments||[]).map(a=>({name:a.filename,url:a.url,image:a.content_type?.startsWith('image/')})),
 embeds:(m.embeds||[]).map(e=>({title:e.title,description:e.description,color:e.color,footer:e.footer?.text})),locked:!!m.components?.length}
}
// Do not retain network chunks while waiting on Discord REST.
async function body(req,max,bytes) {
 const known=Number.isSafeInteger(bytes)&&bytes>=0;
 const data=known?Buffer.allocUnsafe(bytes):null;
 const chunks=[];let used=0;
 for await(const part of req){
  if(used+part.length>max||(known&&used+part.length>bytes))throw new UserError('Request too large.');
  if(known)part.copy(data,used);else chunks.push(part);
  used+=part.length;
 }
 check(!known||used===bytes,'Incomplete upload.');
 return JSON.parse((known?data:Buffer.concat(chunks,used)).toString('utf8'));
}

export class Mobile {
 inflight=0;
 revocation=0;
 profileVersion=0;
 uploading=false;
 feed=new LiveFeed();
 channelRefresh=null;
 sweep(now){
  if(this.pin&&now>=this.pin.until)this.pin=null;
  if(this.session&&now>=this.session.expires){
   this.session=null;this.endStreams();
   sql(this.db,'DELETE FROM mobile_session WHERE g=? AND owner=? AND expires<=?').run(this.guild,this.owner,now);
  }
 }
 constructor(bot,owner){
  this.bot=bot;this.owner=id(owner);this.guild=bot.store.guild;this.clients=this.feed.clients;this.db=bot.store.db;
  this.db.exec('CREATE TABLE IF NOT EXISTS mobile_session(g TEXT PRIMARY KEY,owner TEXT, digest TEXT,expires INTEGER)');
  this.db.exec("CREATE TABLE IF NOT EXISTS mobile_jobs(g TEXT,owner TEXT,n TEXT PRIMARY KEY,due INTEGER, draft TEXT, status TEXT)");
  this.db.exec("CREATE INDEX IF NOT EXISTS mobile_due ON mobile_jobs(g,owner,status,due);");
  sql(this.db,"UPDATE mobile_jobs SET status='Check Discord' WHERE g=? AND status='Sending'").run(this.guild);
  this.session=sql(this.db,'SELECT digest,expires FROM mobile_session WHERE g=? AND owner=?').get(this.guild,owner)
 }
 endStreams(){
  clearTimeout(this.channelRefresh);this.channelRefresh=null;
  this.feed.close(true);
 }
 revoke(){
  this.revocation++;this.profileVersion++;
  sql(this.db,"DELETE FROM mobile_jobs WHERE g=? AND owner=? AND status='Pending'").run(this.guild,this.owner);
  this.pin=null;this.session=null;sql(this.db,'DELETE FROM mobile_session WHERE g=?').run(this.guild);
  this.endStreams();this.adminUntil=0;
 }
 async admin(){
  if(this.adminUntil>Date.now())return true;
  if(this.checking)return this.checking;
  const base='/guilds/'+this.guild,api=this.bot.api;
  // Publish the in-flight promise before any callbacks can invalidate a check.
  this.checking=Promise.resolve().then(async()=>{
   for(let attempt=0;attempt<3;attempt++){
    const profile=this.profileVersion;
    const guild=await api.send('GET',base);
    let allowed=guild.owner_id===this.owner;
    if(!allowed){
     const [member,roles]=await Promise.all([api.send('GET',base+'/members/'+this.owner).catch(e=>{if(e.code===10007)return null;throw e}),api.send('GET',base+'/roles')]);
     allowed=member?.user?.id===this.owner&&roles.some(r=>(r.id===this.guild||member.roles.includes(r.id))&&(BigInt(r.permissions)&8n)!==0n)
    }
    if(profile!==this.profileVersion)continue;
    if(!allowed){this.revoke();return false}
    this.adminUntil=Date.now()+60000;return true
   }
   throw new UserError('Discord roles are changing. Try again shortly.');
  }).finally(()=>{this.checking=null});
  return this.checking
 }
 tick(now){
  if(this.working||now<(this.next??0))return;
  this.next=now+4000;
  const row=sql(this.db,"SELECT n,due,draft FROM mobile_jobs WHERE g=? AND owner=? AND due<=? AND status='Pending' ORDER BY due LIMIT 1").get(this.guild,this.owner,now);
  if(!row)return;
  const set=status=>sql(this.db,'UPDATE mobile_jobs SET status=? WHERE n=?').run(status,row.n);
  if(now-row.due>3600000){set('Expired');return}
  this.working=(async()=>{
   if(!await this.admin())return;
   const claimed=sql(this.db,"UPDATE mobile_jobs SET status='Sending' WHERE n=? AND status='Pending'").run(row.n);
   if(!claimed.changes)return;
   const version=this.revocation,profile=this.profileVersion;
   let cancelled=false;
   const authorized=()=>{
    if(version!==this.revocation||profile!==this.profileVersion)cancelled=true;
    return !cancelled;
   };
   try{await this.run('post',JSON.parse(row.draft),authorized);set('Sent')}
   catch{
    // Retry only a pre-dispatch invalidation. A transport error might have delivered.
    if(!cancelled)set('Check Discord');
    else set(this.revocation!==version?'Cancelled':'Pending');
   }
  })().catch(()=>console.warn('Could not check scheduled post.')).finally(()=>{this.working=null});
 }
 command(i){
  check(i.guild_id===this.guild&&i.member.user.id===this.owner&&(BigInt(i.member.permissions)&8n)!==0n,'Owner access only.');
  if(i.data.options?.[0]?.name==='revoke'){this.revoke();return 'Phone access revoked.'}
  check(i.data.options?.[0]?.name==='pair','Choose pair or revoke.');
  this.adminUntil=Date.now()+60000;
  const code=randomBytes(6).toString('hex').toUpperCase();
  this.pin={digest:hash(code),until:Date.now()+120000,tries:5};
  return 'Feurio Control • Enter this private code in your app within 2 minutes: **'+code+'**. Never share it. Pairing replaces the previous phone.'
 }
 event(t,d){
  if(t==='READY'){this.profileVersion++;this.adminUntil=0;return}
  if((d?.guild_id??d?.id)!==this.guild)return;
  if((t==='GUILD_MEMBER_UPDATE'&&d.user?.id===this.owner)||['GUILD_ROLE_UPDATE','GUILD_ROLE_DELETE','GUILD_UPDATE','GUILD_CREATE','GUILD_MEMBER_REMOVE'].includes(t)&&
    (t!=='GUILD_MEMBER_REMOVE'||d.user?.id===this.owner)){
   this.profileVersion++;this.adminUntil=0;
   if(t==='GUILD_MEMBER_REMOVE')return this.revoke();
   if(this.session||this.pin)void this.admin().catch(()=>{this.adminUntil=0})
  }
  if(!this.clients.size)return;
  if(['MESSAGE_CREATE','MESSAGE_UPDATE','MESSAGE_DELETE','MESSAGE_DELETE_BULK'].includes(t)){
   this.feed.notify(d.channel_id||null);
  }else if(['CHANNEL_CREATE','CHANNEL_DELETE','CHANNEL_UPDATE'].includes(t)&&!this.channelRefresh){
   // One invalidation for a burst of Discord permission/channel changes.
   this.channelRefresh=setTimeout(()=>{this.channelRefresh=null;this.feed.notify(null)},400).unref();
  }
 }
 async http(req,res){
  const route=req.url.slice(8),b=this.bot;
  let slot=false,large=false;
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  const json=(n,o)=>{if(res.destroyed||res.writableEnded||res.headersSent)return;res.writeHead(n,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
  const fail=(n,error)=>json(n,{error});
  try{
   if(req.headers.origin&&req.headers.origin!==origin)return fail(403,'Unexpected origin.');
   const stream=route==='events'&&req.method==='GET';
   if(!stream&&(req.method!=='POST'||req.headers['x-feurio']!=='1'||!req.headers['content-type']?.startsWith('application/json')))return fail(403,'Request denied.');
   const token=(req.headers.cookie||'').split(/;\s*/).find(x=>x.startsWith(cookie+'='))?.slice(cookie.length+1);
   const digest=token&&hash(token);
   const valid=()=>digest&&this.session&&this.session.expires>Date.now()&&digest===this.session.digest;
   if(route!=='pair'&&!valid())return fail(401,'Pair this phone using /mobile pair.');
   if(this.inflight>=12){res.setHeader('Retry-After','3');return fail(429,'Busy. Please retry in a moment.')}
   this.inflight++;slot=true;
   if(stream){
    if(!await this.admin()||!valid())return fail(401,'Pair this phone again.');
    if(res.destroyed||res.closed||res.writableEnded)return;
    return this.feed.open(res,valid,()=>this.admin())
   }
   const bytes=Number(req.headers['content-length']);
   const max=route==='post'?11300000:16384;
   if(bytes>max)return fail(413,'Request too large.');
   if(route==='post'&&(!Number.isFinite(bytes)||bytes>65536)){
    if(this.uploading||busyMemory()){
     res.setHeader('Retry-After','5');return fail(429,'Busy with another upload or low on memory. Try again shortly.')
    }
    this.uploading=true;large=true;
   }
   const p=await body(req,max,bytes);
   if(res.destroyed||res.writableEnded)return;
   check(p&&typeof p==='object','Invalid request.');
   if(route==='pair'){
    const pin=this.pin;
    if(!pin||pin.until<Date.now()||pin.tries--<=0||hash(String(p.code).toUpperCase())!==pin.digest)return fail(401,'Code expired or incorrect. Run /mobile pair for a new one.');
    if(!await this.admin()||this.pin!==pin||pin.until<=Date.now())return fail(401,'Pair this phone again.');
    this.pin=null;this.endStreams();
    const secret=randomBytes(32).toString('hex'),expires=Date.now()+7*86400000;
    sql(this.db,'INSERT OR REPLACE INTO mobile_session VALUES (?,?,?,?)').run(this.guild,this.owner,hash(secret),expires);
    this.session={digest:hash(secret),expires};res.setHeader('Set-Cookie',cookie+'='+secret+'; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=604800');
    return json(200,{ok:true})
   }
   if(!valid())return fail(401,'Pair this phone again.');
   if(route==='logout'){this.revoke();res.setHeader('Set-Cookie',cookie+'=; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=0');return json(200,{ok:true})}
   if(!await this.admin()||!valid())return fail(401,'Pair this phone again.');
   if(route==='state')return json(200,this.state());
   if(!b.gateway.online||!b.ready)return fail(503,'Discord is reconnecting. Try again shortly.');
   const profile=this.profileVersion;
   const result=await this.run(route,p,()=>valid()&&profile===this.profileVersion);
   if(!valid())return fail(401,'Pair this phone again.');
   if(!['channels','chat'].includes(route))console.info('Mobile owner action:',route);
   json(200,result||{ok:true})
  }catch(e){
   if(e instanceof UserError)return fail(400,e.message);
   if(e.status===403)return fail(403,'Check Feurio’s permissions in this channel.');
   if(e.status===404)return fail(404,'Discord item no longer available.');
   if(e.status===429)return fail(429,'Discord rate limit. Please wait.');
   if(e instanceof SyntaxError||e.status===400)return fail(400,'Invalid request. Check your message and permissions.');
   if(!res.headersSent)fail(502,'Could not confirm. Check Discord before retrying.')
  }finally{
   if(large)this.uploading=false;
   if(slot)this.inflight--;
  }
 }
 state(){
  const b=this.bot,c=b.store.config();
  const tickets=sql(this.db,`SELECT id,channel,state,body FROM tickets
    WHERE guild=? ORDER BY state='open' DESC,id DESC LIMIT 100`).all(this.guild).map(row=>{
   const {id,channel,game,issue,platform,state,rev,claimed}=b.tickets.db.unpack(row);
   return {id,channel,game,issue,platform,state,rev,claimed}
  });
  const draws=sql(this.db,`SELECT id,prize,count,status,deadline,channel,winners,
    (SELECT count(*) FROM entries WHERE giveaway=g.id) AS total
    FROM giveaways g WHERE guild=? ORDER BY status='active' DESC,deadline DESC LIMIT 50`)
    .all(this.guild).map(row=>({...row,winners:JSON.parse(row.winners)}));
  const jobs=sql(this.db,"SELECT n,due,status,draft FROM mobile_jobs WHERE g=? AND owner=? ORDER BY status='Pending' DESC,due DESC LIMIT 100").all(this.guild,this.owner).map(({n,due,status,draft})=>{
   const p=JSON.parse(draft);return {n,due,status,channel:p.channel,text:(p.body||p.embed?.title||'').slice(0,100)}
  });
  return {jobs,server:b.welcome.server,online:b.ready&&b.gateway.online,members:b.presence.members,up:Math.round(process.uptime()),memory:Math.round(process.memoryUsage.rss()/MiB),budget:Math.round(memoryLimit/MiB),pressure:busyMemory(),
   presence:c.presence,welcome:c.welcome,target:c.target,tickets,draws,open:b.tickets.db.count(),active:b.store.activeCount(),expires:this.session.expires}
 }
 async run(route,p,valid=()=>true){
  const b=this.bot,a=b.api,g=this.guild,base='/guilds/'+g, get=path=>a.send('GET',path);
  if(route==='channels'){
   const [all,roles,me]=await Promise.all([get(base+'/channels'),get(base+'/roles'),get(base+'/members/'+b.userId)]);
   const cats=new Map(all.filter(c=>c.type===4).map(c=>[c.id,c]));
   return all.filter(c=>[0,5].includes(c.type)&&c.guild_id===g).sort((x,y)=>(cats.get(x.parent_id)?.position??-1)-(cats.get(y.parent_id)?.position??-1)||x.position-y.position)
    .flatMap(c=>{const bits=permissions(c,roles,me);return bits&1024n?[{id:c.id,name:c.name,group:cats.get(c.parent_id)?.name||'Channels',send:!!(bits&2048n),history:!!(bits&65536n)}]:[]})
  }
  if(route==='presence'){
   const message=b.presence.manage(choose(p.action,['pin','switch','remove','resume','add','interval','next']),{type:Number(p.type),text:String(p.text||''),slot:Number(p.slot),seconds:Number(p.seconds)});
   b.nextPanel=0;return {message}
  }
  if(route==='welcome'){
   const c=b.store.config(),style=choose(p.style,['clean','minimal','hype','custom']);
   check(typeof p.enabled==='boolean','Select a delivery setting.');c.welcome.enabled=p.enabled;
   const message=b.welcome.action({type:5,data:{values:[style],components:[{component:{custom_id:'template',value:p.text}}]}},style==='custom'?'welcome-save':'welcome-style',c);
   b.nextPanel=0;return {message}
  }
  if(route==='ticket'){
   const t=b.tickets.db.get(Number(p.ticket)),action=choose(p.action,['claim','release','reopen','confirm-close','confirm-resolve']);
   check(t&&t.channel&&t.rev===p.rev,'Refresh this ticket first.');
   const i={member:{user:{id:this.owner},permissions:'8'},message:{id:t.message},channel_id:t.channel,type:action.startsWith('confirm-')?5:3,
    data:{components:[{component:{custom_id:'reason',value:String(p.reason||'')}}]}};
   return {message:await b.tickets.queue(()=>b.tickets.update(i,action,t.id,String(p.rev),valid))}
  }
  if(route==='giveaway'){
   const action=choose(p.action,['start','end','cancel','reroll']);
   const args=action==='start'?{channel:id(p.channel),duration:limit(p.duration,12),prize:limit(p.prize,256),winners:Number(p.winners)}:{id:id(p.id)};
   return {message:await b.giveaways.command({id:randomBytes(10).toString('hex')},action,args,valid)}
  }
  if(route==='cancelJob'){
   const r=sql(this.db,"DELETE FROM mobile_jobs WHERE g=? AND owner=? AND n=? AND status='Pending'").run(g,this.owner,String(p.n));
   check(r.changes,'Already processed. Check Discord.');return {message:'Scheduled post cancelled.'}
  }
  choose(route,['target','chat','post','pin','unpin','edit','delete']);
  const channel=id(p.channel);const room=await textChannel(a,g,channel);
  const ticket=b.tickets.db.byChannel(channel);
  if(ticket)await b.tickets.scope(b.tickets.config,ticket);
  check(valid(),'Phone disconnected.');
  const path='/channels/'+channel+'/messages';
  if(route==='target'){b.store.change(c=>{check(channel!==c.channel,'Choose a destination outside the control channel.');c.target=channel});b.nextPanel=0;return {message:'Announcement channel saved.'}}
  if(route==='chat')return (await get(path+'?limit=50'+(p.before?'&before='+id(p.before):''))).reverse().map(m=>msg(m,b.userId));
  if(route==='post'){
   const payload={content:limit(p.body??'',2000,0)};
   if(p.reply)payload.message_reference={message_id:id(p.reply),channel_id:channel,fail_if_not_exists:true};
   if(p.embed)payload.embeds=[{title:limit(p.embed.title,256),description:limit(p.embed.description,4096),color:Number(choose(p.embed.color,[0xe4252c,0xff632e,0x42bc99,0x647cff])),...(p.embed.footer?{footer:{text:limit(p.embed.footer,512)}}:{})}];
   if(p.everyone===true){payload.allowed_mentions={parse:['everyone'],replied_user:false}}
   const files=[];
   if(p.file){
    check(typeof p.file.data==='string'&&p.file.data.length<=11184812,'Invalid attachment.');
    const data=Buffer.from(p.file.data,'base64');p.file.data=null;check(data.length>0&&data.length<=8388608,'File must be 1 byte to 8 MB.');
    const filename=limit(p.file.name,150).replace(/[^a-zA-Z0-9_.-]/g,'_');
    files.push({filename,data:new Blob([data])})
   }
   check(payload.content||files.length||payload.embeds,'Write something first.');
   check(typeof p.nonce==='string'&&/^[a-f0-9]{20}$/.test(p.nonce),'Invalid message reference.');
   if(p.everyone===true){
    const [roles,me]=await Promise.all([get(base+'/roles'),get(base+'/members/'+b.userId)]);
    check(permissions(room,roles,me)&131072n,'Feurio cannot mention everyone in this channel.');
    check(valid(),'Phone disconnected.');
   }
   if(p.due){
    check(!p.file&&!p.reply&&!p.everyone,'Schedules support text and embeds without pings.');
    check(Number.isSafeInteger(p.due)&&p.due>Date.now()+5000&&p.due<Date.now()+31536000000,'Choose a future time within one year.');
    check(sql(this.db,"SELECT count(*) AS n FROM mobile_jobs WHERE g=? AND status='Pending'").get(g).n<50,'Maximum 50 pending posts.');
    const draft=JSON.stringify({channel,body:payload.content,embed:p.embed,nonce:p.nonce});
    const added=sql(this.db,"INSERT OR IGNORE INTO mobile_jobs VALUES(?,?,?,?,?,'Pending')").run(g,this.owner,p.nonce,p.due,draft);
    if(!added.changes){
     const previous=sql(this.db,"SELECT draft,due,status FROM mobile_jobs WHERE n=? AND g=? AND owner=?").get(p.nonce,g,this.owner);
     check(previous?.draft===draft&&previous.due===p.due&&previous.status==='Pending','This reference was already used. Check scheduled posts.');
    }
    sql(this.db,"DELETE FROM mobile_jobs WHERE g=? AND due<? AND status NOT IN ('Pending','Sending')").run(g,Date.now()-604800000);
    return {scheduled:true}
   }
   return msg(await a.post(channel,payload,p.nonce,files,valid),b.userId)
  }
  const item=path+'/'+id(p.id);
  if(route==='pin'||route==='unpin'){await a.send(route==='pin'?'PUT':'DELETE','/channels/'+channel+'/messages/pins/'+p.id,undefined,undefined,valid);return {ok:true}}
  const m=await get(item);
  check(valid(),'Phone disconnected.');
  check(m.author?.id===b.userId&&!m.components?.length&&!b.store.hasGiveaway(p.id),'Only ordinary posts from Feurio can be changed here.');
  if(route==='delete')await a.send('DELETE',item,undefined,undefined,valid);else await a.edit(channel,p.id,{content:limit(p.body,2000)},valid);
  return {ok:true}
 }
}
