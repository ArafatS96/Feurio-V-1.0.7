import { observe } from './resources.js';
import { healthServer } from './http.js';
import { Gateway } from './discord/gateway.js';
import { Rest } from './discord/rest.js';
import { Store } from './storage.js';
import { Bot } from './bot.js';
import { isId, logError } from './common.js';

const token = process.env.DISCORD_TOKEN?.trim();
const guild = process.env.GUILD_ID?.trim();
const port = Number(process.env.PORT || 10000);
if (!token || !isId(guild) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Provide DISCORD_TOKEN, a valid GUILD_ID and a valid PORT.');
}
const store = new Store(process.env.DB_PATH || './data/bot.sqlite', guild);
const gateway = new Gateway(token, (t,d) => bot.event(t,d));
const bot = new Bot(store, new Rest(token), gateway);
const owner=process.env.MOBILE_OWNER_ID?.trim();
if(owner) {
  const {Mobile}=await import('./mobile.js');
  bot.mobile=new Mobile(bot,owner);
  gateway.mobile=true;
}
const http = healthServer(bot.mobile,bot);
const stopMetrics=observe(bot);
http.on('error',error=>{console.error('HTTP listener error',error.code);process.exit(1)});
process.on('uncaughtExceptionMonitor',(error,origin)=>{
  console.error('Fatal process error',origin,error.name,error.code??'',Math.round(process.memoryUsage.rss()/1048576));
});

http.listen(port, '0.0.0.0', () => console.info('HTTP listening on', port));
gateway.connect();
const tick = setInterval(() => {
  try { bot.tick(); } catch (e) { logError('Scheduler',e); }
}, 1000);

function shutdown(signal) {
  console.info('Stopping Feurio',signal,Math.floor(process.uptime()),'seconds uptime');
  stopMetrics();
  bot.mobile?.feed.close();
  clearInterval(tick);
  gateway.stop();
  http.close();
  // Let pending REST operations settle. SQLite transactions are synchronous.
  setTimeout(() => process.exit(0), 10000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.once('exit', () => store.close());
