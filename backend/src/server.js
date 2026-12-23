import { createApp, initialize, startMarketCloseScheduler } from './app.js';
import { config } from './config.js';
import { closeDatabase } from './db.js';
import { closeRedis } from './redis.js';
import { logger } from './logger.js';
import { startMemoryGuard } from './memory-guard.js';
import { startMarketOpenScheduler } from './markets.js';
import { attachSportsbookWebSocket } from './sportsbook-next/ws-gateway.js';
import { emitSportsbookRuntimeDiagnostic } from './sportsbook-next/runtime-diagnostics.js';

await initialize();
try {
  await emitSportsbookRuntimeDiagnostic({ runtimeRole: "api" });
} catch {
  logger.warn("Sportsbook API runtime diagnostic unavailable");
}
startMemoryGuard({ label: 'core' });
const stopMarketCloseScheduler=startMarketCloseScheduler();
const stopMarketOpenScheduler=startMarketOpenScheduler();
const server=createApp();
let stopSportsbookWebSocket=async()=>{};
try{
  stopSportsbookWebSocket=await attachSportsbookWebSocket(server);
}catch(error){
  logger.error("Sportsbook WebSocket unavailable; HTTP polling fallback remains enabled",{error:error.message});
  server.on("upgrade",(request,socket)=>{
    if(new URL(request.url||"/","http://localhost").pathname==="/ws/sportsbook"){
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });
}
server.keepAliveTimeout=65000;server.headersTimeout=66000;server.requestTimeout=30000;
server.listen(config.port,config.host,()=>logger.info('Core listening',{host:config.host,port:config.port,database:'postgresql',cache:'redis'}));
async function shutdown(signal){logger.info('Shutdown requested',{signal});stopMarketCloseScheduler&&stopMarketCloseScheduler();stopMarketOpenScheduler&&stopMarketOpenScheduler();await stopSportsbookWebSocket();server.close(async()=>{await Promise.allSettled([closeDatabase(),closeRedis()]);process.exit(0)});setTimeout(()=>process.exit(1),10000).unref();}
process.on('SIGTERM',()=>shutdown('SIGTERM'));process.on('SIGINT',()=>shutdown('SIGINT'));
