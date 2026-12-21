import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deployDatabaseMutationsAllowed } from "../../deploy/predeploy-policy.js";

 test("deploy-time database mutations are disabled unless explicitly enabled", () => {
  assert.equal(deployDatabaseMutationsAllowed({}), false);
  assert.equal(deployDatabaseMutationsAllowed({ ALLOW_DEPLOY_DATABASE_MUTATIONS: "false" }), false);
  assert.equal(deployDatabaseMutationsAllowed({ ALLOW_DEPLOY_DATABASE_MUTATIONS: "yes" }), false);
  assert.equal(deployDatabaseMutationsAllowed({ ALLOW_DEPLOY_DATABASE_MUTATIONS: "TRUE" }), true);
});

test("predeploy always checks schema readiness after the opt-in mutation gate", async () => {
  const source = await readFile(new URL("../../deploy/predeploy.js", import.meta.url), "utf8");
  const gateStart = source.indexOf("if (deployDatabaseMutationsAllowed(process.env))");
  const gateEnd = source.indexOf("// Readiness is always enforced.");
  const schemaCheck = source.indexOf("await run('schema readiness', 'migrations/schema-ready.js'");
  assert.ok(gateStart >= 0 && gateEnd > gateStart && schemaCheck > gateEnd);
  const mutationBlock = source.slice(gateStart, gateEnd);
  assert.match(mutationBlock, /migrations\/migrate\.js/);
  assert.match(mutationBlock, /migrations\/seed\.js/);
  assert.match(mutationBlock, /migrations\/ensure-owner\.js/);
});
