import { monitorEventLoopDelay } from 'node:perf_hooks';

export const MiB=1024*1024;
const container=process.constrainedMemory?.()||0;
const configured=Number(process.env.MEMORY_BUDGET_MB);
const budget=Number.isFinite(configured)&&configured>=128&&configured<=65536 ? configured*MiB : 512*MiB;
export const limit=Math.min(budget,container||budget);
export const busyMemory=()=>process.memoryUsage.rss()>=limit*0.72;

// Cache only constant parameterized SQL, never user content or query results.
// Bound this per database, and let a closed connection be collected.
const statements=new WeakMap();
export function sql(db,text) {
  let table=statements.get(db);
  if (!table) statements.set(db,table=new Map());
  let query=table.get(text);
  if (!query) {
    query=db.prepare(text);
    if (table.size>=72) table.delete(table.keys().next().value);
    table.set(text,query);
  }
  return query;
}

export function maintain(bot,now=Date.now(),pressure=busyMemory()) {
  bot.api.sweep?.(now);
  bot.drafts.sweep();
  for(const [key,until] of bot.giveaways.retry) if (until<=now) bot.giveaways.retry.delete(key);
  bot.welcome.sweep(now);
  bot.mobile?.sweep(now);
  if (pressure) bot.store.db.exec('PRAGMA shrink_memory');
}

export function observe(bot) {
  const delay=monitorEventLoopDelay({resolution:100});delay.enable();
  let last=0,wasHigh=false,peak=0;
  const sample=()=>{
    try {
      const now=Date.now(),m=process.memoryUsage(),high=busyMemory();
      peak=Math.max(peak,m.rss);
      maintain(bot,now,high);
      if (now-last>=300000||high!==wasHigh) {
        const mb=v=>Math.round(v/MiB);
        const metrics={version:'1.0.7',time:new Date().toISOString(),uptimeSec:Math.floor(process.uptime()),
          rssMiB:mb(m.rss),peakSampleMiB:mb(peak),processPeakMiB:Math.round(process.resourceUsage().maxRSS/1024),heapUsedMiB:mb(m.heapUsed),externalMiB:mb(m.external),
          budgetMiB:mb(limit),pressure:high,discord:bot.ready&&bot.gateway.online,
          delayMaxMs:Math.round(delay.max/1e6),streams:bot.mobile?.clients.size??0,
          pendingMobile:bot.mobile?.inflight??0,waitingDMs:bot.welcome.waiting.length};
        console.info('FeurioRuntime',JSON.stringify(metrics));
        delay.reset();last=now;wasHigh=high;peak=0;
      }
    } catch (e) { console.error('Maintenance failed',e.code||e.name); }
  };
  sample();
  const timer=setInterval(sample,30000).unref();
  return ()=>{clearInterval(timer);delay.disable()};
}
