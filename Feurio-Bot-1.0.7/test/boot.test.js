import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {fileURLToPath} from 'node:url';

test('offline process starts its HTTP listener, logs memory, ticks and shuts down', {timeout:15000},async t=>{
 const temp=createServer();
 temp.listen(0,'127.0.0.1');await once(temp,'listening');
 const port=temp.address().port;
 await new Promise(done=>temp.close(done));
 // No external Discord calls or real credentials. Stub before importing the entry point.
 const bootstrap=[
  "globalThis.WebSocket=class {readyState=0;close(){this.readyState=3}};",
  "globalThis.fetch=()=>{throw Error('Unplanned network call')};",
  "await import('./src/index.js');",
  "setTimeout(()=>process.emit('SIGTERM','SIGTERM'),1800);"
 ].join('\n');
 const child=spawn(process.execPath,['--input-type=module','-e',bootstrap],{
  cwd:fileURLToPath(new URL('../',import.meta.url)),
  env:{...process.env,PORT:String(port),DB_PATH:':memory:',DISCORD_TOKEN:'fixture-token',
       GUILD_ID:'100000000000000000',MOBILE_OWNER_ID:'200000000000000000'},
  stdio:['ignore','pipe','pipe']
 });
 t.after(()=>{if(child.exitCode===null)child.kill()});
 const exit=once(child,'exit');
 let logs='';const active=Promise.withResolvers();
 child.stdout.on('data',b=>{logs+=b;if(logs.includes('HTTP listening'))active.resolve()});
 child.stderr.on('data',b=>logs+=b);
 await Promise.race([active.promise,exit.then(()=>assert.fail('Exited early '+logs))]);
 const base='http://127.0.0.1:'+port;
 assert.equal((await fetch(base+'/healthz')).status,200);
 assert.equal((await fetch(base+'/readyz')).status,503);
 const [code]=await exit;
 assert.equal(code,0);
 assert.match(logs,/FeurioRuntime .*rssMiB/);
 assert.match(logs,/Stopping Feurio SIGTERM/);
 assert.doesNotMatch(logs,/fixture-token|Maintenance failed|Fatal process/);
});
