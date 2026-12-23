#!/usr/bin/env bash
# Local, disposable PostgreSQL cluster. Never use an ambient database or Supabase URL.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$(pg_config --bindir):$PATH"
work="$(mktemp -d)"
export PGHOST="$work" PGPORT=54883 PGUSER=test_admin PGDATABASE=postgres
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS
cleanup() {
  if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; fi
  pg_ctl -D "$work/db" -m immediate stop >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
initdb -U "$PGUSER" --no-locale -E UTF8 -D "$work/db" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$work/db" -l "$work/postgres.log" -o "-c listen_addresses='' -k $work -p $PGPORT" -w start
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create role test_api login noinherit;
grant anon, authenticated, service_role to test_api;
create schema auth;
create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);
create function auth.uid() returns uuid language sql as
  $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
grant usage on schema auth to authenticated, service_role;
SQL
for migration in supabase/migrations/*.sql; do
  psql -X -1 -v ON_ERROR_STOP=1 -q -f "$migration"
done
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
grant select,update on public.work_posts to service_role;
grant select on public.work_applications to service_role;
insert into auth.users(id,email) values
 ('11111111-1111-4111-8111-111111111111','owner@example.invalid'),
 ('22222222-2222-4222-8222-222222222222','worker@example.invalid'),
 ('33333333-3333-4333-8333-333333333333','other@example.invalid');
insert into public.work_posts(id,owner_id,poster_type,work_type,title,category,location,pay_type,description)
 values('44444444-4444-4444-8444-444444444444','11111111-1111-4111-8111-111111111111','Homeowner','Contract','Cleanup','Landscaping','Test','job','Synthetic');
insert into public.work_applications(id,post_id,worker_id,message)
 values('55555555-5555-4555-8555-555555555555','44444444-4444-4444-8444-444444444444','22222222-2222-4222-8222-222222222222','Available');
set role authenticated;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',false);
select shiftstack_decide_application('55555555-5555-4555-8555-555555555555','accepted');
reset role;
insert into public.shiftstack_payment_runtime(id,ledger_token_sha256)
  values(1,encode(sha256(convert_to(repeat('a',64),'UTF8')),'hex'));
SQL

# Pinned official Linux binary. Verify before extraction. No repository or cloud credentials.
archive=postgrest-v16.8-linux-static-x86-64.tar.xz
curl --fail --silent --show-error --location --retry 2 --max-time 90 \
  "https://github.com/PostgREST/postgrest/releases/download/v16.8/$archive" -o "$work/postgrest.tar.xz"
echo "b71a3d14938c9539d04080d14ecfb21bf2ee010feb8f20261abd38eabcaf2fac  $work/postgrest.tar.xz" | sha256sum --check
tar -xJf "$work/postgrest.tar.xz" -C "$work"
export PGRST_DB_URI="postgresql://test_api@/postgres?host=$work&port=$PGPORT"
export PGRST_JWT_SECRET="$(openssl rand -hex 32)"
export PGRST_SERVER_HOST=127.0.0.1 PGRST_SERVER_PORT=34321 PGRST_DB_ANON_ROLE=anon PGRST_DB_SCHEMAS=public
"$work/postgrest" >"$work/postgrest.log" 2>&1 &
server=$!
for i in {1..50}; do
  kill -0 "$server" 2>/dev/null || { cat "$work/postgrest.log"; exit 1; }
  if curl -fsS 'http://127.0.0.1:34321/' >/dev/null 2>&1; then break; fi
  sleep 0.2
done
node tests/sandbox-postgrest.mjs
