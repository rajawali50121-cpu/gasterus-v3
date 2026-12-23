import { query, closeDatabase } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { VERIFIED_RESULTS_SQL } from "./internal-model-replay.js";
import { buildWalkForwardSoccerBacktest } from "./internal-model-backtest.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

function assertStagingDatabase(){
  const expected="vuyoctyyrnctetkpbvyw";
  if(String(process.env.DATABASE_PROVIDER||"").toLowerCase()!=="supabase"||
     String(process.env.SPORTSBOOK_INTERNAL_MODEL_BACKTEST_TARGET||"").toLowerCase()!=="staging"||
     String(process.env.SPORTSBOOK_INTERNAL_MODEL_BACKTEST_CONFIRM_STAGING||"").toLowerCase()!=="true"||
     String(process.env.SUPABASE_PROJECT_REF||"")!==expected){
    throw new Error("INTERNAL_MODEL_BACKTEST_STAGING_CONFIRMATION_REQUIRED");
  }
  const raw=process.env.DATABASE_URL_OVERRIDE||config.databaseUrl;
  const parsed=new URL(raw);
  const username=decodeURIComponent(parsed.username||"");
  const projectRef=username.split(".").at(-1);
  if(!username||projectRef!==expected)throw new Error("INTERNAL_MODEL_BACKTEST_DATABASE_IDENTITY_MISMATCH");
  return {projectRefMatch:true};
}
async function main(){
  if(String(process.env.SPORTSBOOK_INTERNAL_MODEL_BACKTEST_ENABLED||"").toLowerCase()!=="true")
    throw new Error("INTERNAL_MODEL_BACKTEST_DISABLED");
  const identity=assertStagingDatabase();
  const source=await query(VERIFIED_RESULTS_SQL);
  const report=buildWalkForwardSoccerBacktest(source.rows);
  logger.info("Internal Soccer model walk-forward backtest completed (read-only)",{
    ...identity,sourceRows:source.rowCount,...report
  });
}
const isMain=process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url);
if(isMain){
  main().catch(error=>{
    logger.error("Internal Soccer model backtest stopped safely",{
      code:error?.code||error?.message||"INTERNAL_MODEL_BACKTEST_FAILED"
    });
    process.exitCode=1;
  }).finally(()=>closeDatabase());
}
