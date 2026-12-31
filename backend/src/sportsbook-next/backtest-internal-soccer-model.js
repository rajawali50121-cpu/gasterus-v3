import { query, closeDatabase } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { BACKTEST_VERIFIED_RESULTS_SQL } from "./internal-model-replay.js";
import { buildCompetitionScopedWalkForwardSoccerBacktest } from "./internal-model-backtest.js";
import { assertStagingDatabaseIdentity } from "./replay-internal-elo.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

async function main(){
  if(String(process.env.SPORTSBOOK_INTERNAL_MODEL_BACKTEST_ENABLED||"").toLowerCase()!=="true")
    throw new Error("INTERNAL_MODEL_BACKTEST_DISABLED");
  const identity=assertStagingDatabaseIdentity({env:process.env,databaseUrl:process.env.DATABASE_URL_OVERRIDE||config.databaseUrl});
  const source=await query(BACKTEST_VERIFIED_RESULTS_SQL);
  const report=buildCompetitionScopedWalkForwardSoccerBacktest(source.rows);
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
