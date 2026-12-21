// Normalize Railway environment variable aliases
process.env.DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_PRIVATE_URL || process.env.DATABASE_PUBLIC_URL || '';
process.env.REDIS_URL = process.env.REDIS_URL || process.env.REDIS_PRIVATE_URL || process.env.REDIS_PUBLIC_URL || '';
if (process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_DEPLOYMENT_ID) process.env.NODE_ENV = 'production';

// Production credentials must be explicitly provisioned in Railway.
// Never silently substitute predictable defaults: doing so would make a
// missing secret look healthy while weakening authentication and encryption.
const requiredSecrets = [
  'MEMBER_PROXY_SECRET',
  'ADMIN_PROXY_SECRET',
  'OPS_INTERNAL_SECRET',
  'SESSION_HMAC_KEY',
  'API_KEY_PEPPER',
  'MFA_ENCRYPTION_KEY_BASE64'
];
for (const name of requiredSecrets) {
  const value = String(process.env[name] || '').trim();
  if (value.length < 32) {
    throw new Error(`[security] ${name} is missing or too short; configure a unique secret in Railway.`);
  }
}
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { readSportsbookRiskGuardLimits } from '../backend/src/sportsbook-next/internal-odds-engine.js';
import { deployDatabaseMutationsAllowed } from './predeploy-policy.js';

const ROOT = resolve(process.cwd());
const coreDir = resolve(ROOT, 'backend');
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

function run(label, script, attempts = 1, delayMs = 3000) {
  return (async () => {
    let last;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await new Promise((resolvePromise, reject) => {
          const child = spawn(process.execPath, [script], { cwd: coreDir, env: process.env, stdio: 'inherit' });
          child.once('error', reject);
          child.once('exit', code => code === 0 ? resolvePromise() : reject(new Error(`${label} exited with ${code}`)));
        });
        return;
      } catch (error) {
        last = error;
        console.error(`[predeploy] ${label} attempt ${attempt}/${attempts} failed: ${error.message}`);
        if (attempt < attempts) await sleep(delayMs);
      }
    }
    throw last;
  })();
}

console.log(JSON.stringify({ service:'gasterus-predeploy', version:'6.9.0', phase:'start' }));
await run('dependency readiness', 'migrations/wait-dependencies.js', 60, 3000);
if (deployDatabaseMutationsAllowed(process.env)) {
  console.log(JSON.stringify({
    service:'gasterus-predeploy',
    phase:'database-mutations-enabled',
    reason:'ALLOW_DEPLOY_DATABASE_MUTATIONS=true'
  }));
  await run('database migration', 'migrations/migrate.js', 3, 3000);
  await run('database seed', 'migrations/seed.js', 3, 3000);
  await run('ensure initial owner', 'migrations/ensure-owner.js', 2, 2000);
} else {
  console.log(JSON.stringify({
    service:'gasterus-predeploy',
    phase:'database-mutations-skipped',
    reason:'ALLOW_DEPLOY_DATABASE_MUTATIONS is not true'
  }));
}
// Readiness is always enforced. Pending migrations cause a fail-closed deploy;
// the deploy must not apply them implicitly.
await run('schema readiness', 'migrations/schema-ready.js', 5, 2000);
await run('sportsbook go-live verification', 'migrations/verify-sportsbook-v2-go-live.js', 2, 2000);
const riskCaps = readSportsbookRiskGuardLimits(process.env);
if (!riskCaps.configured) {
  throw new Error('[sportsbook] SPORTSBOOK_MAX_STAKE, SPORTSBOOK_MAX_MEMBER_EXPOSURE and SPORTSBOOK_MAX_MARKET_LIABILITY must be valid positive integers before deployment.');
}
console.log(JSON.stringify({
  service:'gasterus-predeploy',
  version:'6.9.1',
  status:'risk-guard-ready',
  riskCapsConfigured:true,
  betAcceptanceEnabled:String(process.env.SPORTSBOOK_BET_ACCEPTANCE_ENABLED||'').toLowerCase()==='true'
}));
console.log(JSON.stringify({ service:'gasterus-predeploy', version:'6.9.1', status:'ok' }));
