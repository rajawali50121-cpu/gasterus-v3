import { createApp, initialize, startMarketCloseScheduler } from './app.js';
import { config } from './config.js';
import { closeDatabase } from './db.js';
import { closeRedis } from './redis.js';
import { logger } from './logger.js';
import { startMemoryGuard } from './memory-guard.js';
import { startMarketOpenScheduler } from './markets.js';
import { attachSportsbookWebSocket } from './sportsbook-next/ws-gateway.js';

await initialize();
startMemoryGuard({ label: 'core' });
const stopMarketCloseScheduler=startMarketCloseScheduler();
const stopMarketOpenScheduler=startMarketOpenScheduler();
const server=createApp();
const stopSportsbookWebSocket=await attachSportsbookWebSocket(server);
server.keepAliveTimeout=65000;server.headersTimeout=66000;server.requestTimeout=30000;
server.listen(config.port,config.host,()=>logger.info('Core listening',{host:config.host,port:config.port,database:'postgresql',cache:'redis'}));
async function shutdown(signal){logger.info('Shutdown requested',{signal});stopMarketCloseScheduler&&stopMarketCloseScheduler();stopMarketOpenScheduler&&stopMarketOpenScheduler();await stopSportsbookWebSocket();server.close(async()=>{await Promise.allSettled([closeDatabase(),closeRedis()]);process.exit(0)});setTimeout(()=>process.exit(1),10000).unref();}
process.on('SIGTERM',()=>shutdown('SIGTERM'));process.on('SIGINT',()=>shutdown('SIGINT'));
