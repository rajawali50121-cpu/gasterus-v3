import pg from 'pg';
import { createClient } from 'redis';
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, resolveSupabasePgSslOptions } from '../src/postgres-ssl.js';
const { Pool } = pg;
const databaseUrl=String(process.env.DATABASE_URL||process.env.POSTGRES_URL||process.env.DATABASE_PRIVATE_URL||process.env.DATABASE_PUBLIC_URL||'').trim(),redisUrl=String(process.env.REDIS_URL||process.env.REDIS_PRIVATE_URL||process.env.REDIS_PUBLIC_URL||'').trim();
if(!databaseUrl)throw new Error('DATABASE_URL is required');if(!redisUrl)throw new Error('REDIS_URL is required');
const databaseProvider=String(process.env.DATABASE_PROVIDER||'').trim().toLowerCase();
if(databaseProvider==='supabase')assertSupabaseSessionConnection(databaseUrl);
const normalizedDatabaseUrl=normalizeSupabasePgConnectionString(databaseUrl,databaseProvider);
const pool=new Pool({
  connectionString:normalizedDatabaseUrl,
  max:1,
  connectionTimeoutMillis:4000,
  application_name:'gasterus-startup-check',
  ssl:databaseProvider==='supabase'
    ? resolveSupabasePgSslOptions()
    : (shouldUsePostgresSsl(normalizedDatabaseUrl)?{rejectUnauthorized:true}:undefined)
});
const redis=createClient({url:redisUrl,socket:{connectTimeout:4000,reconnectStrategy:false}});
try{await pool.query('SELECT 1');await redis.connect();if(await redis.ping()!=='PONG')throw new Error('Redis did not return PONG');console.log(JSON.stringify({status:'ready',postgres:true,redis:true}));}
finally{await Promise.allSettled([pool.end(),redis.isOpen?redis.quit():Promise.resolve()]);}
