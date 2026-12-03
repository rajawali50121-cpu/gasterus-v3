import { randomUUID } from 'node:crypto';
import { tx, closeDatabase } from '../src/db.js';
import { hashPassword } from '../src/security.js';
import { ensureSystemAccounts } from '../src/ledger.js';

const username=String(process.env.OWNER_USERNAME||'owner').trim();
const password=String(process.env.OWNER_PASSWORD||'');

try {
  const result=await tx(async client=>{
    await ensureSystemAccounts(client);
    const existingOwner=await client.query(`
      SELECT u.id,u.username
      FROM users u JOIN user_roles ur ON ur.user_id=u.id
      WHERE ur.role_code='OWNER'
      ORDER BY ur.assigned_at ASC
      LIMIT 1
    `);
    if(existingOwner.rowCount) return {created:false,username:existingOwner.rows[0].username};
    if(!password) {
      console.log('Owner bootstrap skipped: OWNER_PASSWORD not set and no OWNER exists yet');
      return {created:false,username:'(pending manual bootstrap)'};
    }
    if(!username||username.length<3||username.length>64) throw new Error('OWNER_USERNAME must contain 3-64 characters');
    if(password.length<14||password.length>128) throw new Error('OWNER_PASSWORD must contain 14-128 characters');
    const usernameConflict=await client.query('SELECT id FROM users WHERE lower(username)=lower($1) LIMIT 1',[username]);
    if(usernameConflict.rowCount) throw new Error('OWNER_USERNAME is already assigned to a non-OWNER account; refusing privilege escalation');
    const hash=await hashPassword(password);
    const userId=randomUUID();
    await client.query(`INSERT INTO users(id,username,password_hash,status,mfa_enabled,mfa_secret_encrypted,rules_accepted_at) VALUES($1,$2,$3,'ACTIVE',false,NULL,now())`,[userId,username,hash]);
    await client.query(`INSERT INTO user_roles(user_id,role_code,assigned_by) VALUES($1,'OWNER',$1),($1,'SUPERVISOR',$1) ON CONFLICT DO NOTHING`,[userId]);
    return {created:true,username};
  });
  console.log(result.created?`Initial owner created without TOTP: ${result.username}`:`Owner bootstrap skipped: ${result.username}`);
} finally {
  await closeDatabase();
}
