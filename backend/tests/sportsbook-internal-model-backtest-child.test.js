import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { runInternalModelBacktestChild } from "../src/sportsbook-next/worker-supervisor.js";

test("internal model backtest is disabled by default",async()=>{
  let spawned=false;
  const result=await runInternalModelBacktestChild({env:{},spawnProcess(){spawned=true;throw new Error("must not spawn");}});
  assert.deepEqual(result,{skipped:true});
  assert.equal(spawned,false);
});

test("internal model backtest runs as a read-only child when enabled",async()=>{
  const child=new EventEmitter();
  const promise=runInternalModelBacktestChild({
    env:{SPORTSBOOK_INTERNAL_MODEL_BACKTEST_ENABLED:"true"},
    spawnProcess(_command,args){assert.deepEqual(args,["backend/src/sportsbook-next/backtest-internal-soccer-model.js"]);queueMicrotask(()=>child.emit("exit",0,null));return child;}
  });
  assert.deepEqual(await promise,{ran:true,readOnly:true});
});

test("failed internal model backtest holds worker startup",async()=>{
  const child=new EventEmitter();
  const promise=runInternalModelBacktestChild({
    env:{SPORTSBOOK_INTERNAL_MODEL_BACKTEST_ENABLED:"true"},
    spawnProcess(){queueMicrotask(()=>child.emit("exit",1,null));return child;}
  });
  await assert.rejects(promise,/INTERNAL_MODEL_BACKTEST_CHILD_FAILED/);
});
