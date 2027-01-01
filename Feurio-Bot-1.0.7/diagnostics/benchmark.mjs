import {setImmediate as turn} from 'node:timers/promises';
const [mode='idle',n='3000']=process.argv.slice(2);
const load=f=>import('../src/'+f+'.js');
const {Store}=await load('storage'),{Bot}=await load('bot'),{Mobile}=await load('mobile');
const guild='200000000000000000',owner='100000000000000000';
const store=new Store(':memory:',guild);
const bot=new Bot(store,{}, {online:true,send:()=>true});
bot.presence.members=120;bot.ready=true;
const mobile=bot.mobile=new Mobile(bot,owner);
mobile.session={expires:Date.now()+604800000};
const base=Date.now();
if(mode==='records'){
 for(let i=0;i<100;i++)bot.tickets.db.create(String(100000000000000020n+BigInt(i)),{category:owner},{issue:'x'.repeat(500),platform:'Android',game:'Game'});
 for(let i=0;i<50;i++)store.create(String(300000000000000000n+BigInt(i)),owner,'Prize',1,base+900000000)
}
let statements=0;const orig=store.db.prepare.bind(store.db);store.db.prepare=(...args)=>{statements++;return orig(...args)};
let start=performance.now(),count=0;const rss=()=>Math.round(process.memoryUsage.rss()/1048576*10)/10,first=rss(),values=[];
for(let i=1;i<=+n;i++){
 if(mode==='idle'){
  const now=base+i*1000; bot.tick(now);
  if(i%15===0){JSON.stringify(mobile.state());count++}
  await turn();
 }else{
  JSON.stringify(mobile.state());count++;
  if(i%10===0)await turn()
 }
 if(i%Math.floor(+n/10)===0)values.push(rss());
 if(i%50===0&&rss()>370)break;
}
console.log(JSON.stringify({mode,count,statements,first,end:rss(),samples:values,peakMiB:process.resourceUsage().maxRSS/1024,elapsed:Math.round(performance.now()-start)}));
store.close()
