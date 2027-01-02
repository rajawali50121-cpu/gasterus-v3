const SCRIPT="if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end";
const errorWithCode=(code,cause)=>Object.assign(new Error(code,cause?{cause}:undefined),{code});
export async function createRedisLease({redis,key,token,ttlMs,renewIntervalMs,onLost=()=>{}}={}){
 if(!redis||typeof redis.eval!=="function"||typeof key!=="string"||!key||typeof token!=="string"||!token||!Number.isSafeInteger(ttlMs)||ttlMs<1000||!Number.isSafeInteger(renewIntervalMs)||renewIntervalMs<100)throw errorWithCode("WORKER_LEASE_CONFIG_INVALID");
 let lost=false,stopped=false,timer=null,renewal=null,lossError=null;
 const markLost=error=>{if(lost||stopped)return;lost=true;lossError=error?.code?error:errorWithCode("WORKER_LEASE_RENEWAL_FAILED",error);if(timer)clearInterval(timer);timer=null;try{onLost(lossError);}catch{}};
 const renew=async()=>{if(stopped||lost||renewal)return renewal;renewal=(async()=>{try{const result=await redis.eval(SCRIPT,{keys:[key],arguments:[token,String(ttlMs)]});if(Number(result)!==1)throw errorWithCode("WORKER_LEASE_LOST");}catch(error){markLost(error);throw lossError;}finally{renewal=null;}})();return renewal;};
 await renew();if(lost)throw lossError;timer=setInterval(()=>{void renew().catch(()=>{});},renewIntervalMs);timer.unref?.();
 return{get lost(){return lost;},assertOwned(){if(lost||stopped)throw lossError||errorWithCode("WORKER_LEASE_STOPPED");},async stop(){if(stopped)return;stopped=true;if(timer)clearInterval(timer);timer=null;if(renewal)await renewal.catch(()=>{});}};
}
