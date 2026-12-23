// Isolated PostgreSQL with synthetic identities. The application role cannot bypass RLS.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

export async function bookingDatabase(dataDir) {
  const db = new PGlite(dataDir);
  const owner = crypto.randomUUID(), worker = crypto.randomUUID(), other = crypto.randomUUID();
  const as = id => db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
  const rows = async (sql,params=[]) => (await db.query(sql,params)).rows;
  await db.exec(`
    create role authenticated; create role anon; create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql as
      $$ select current_setting('request.jwt.claim.sub',true)::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  const dir='supabase/migrations/';
  for(const file of readdirSync(dir).sort().filter(f=>/^(20261006|20261215172838|20261220233500|20261222012500)_/.test(f))){
    await db.exec(readFileSync(dir+file,'utf8').replace('create extension if not exists pgcrypto;',''));
  }
  for(const id of [owner,worker,other])await db.query('insert into auth.users values($1,$2,null)',[id,id+'@example.invalid']);
  await db.exec('set role authenticated');
  return {db, owner, worker, other, as, rows};
}
