
create table public.shiftstack_sandbox_connect_sessions (
 worker_id uuid primary key references auth.users(id),
 nonce uuid not null unique default gen_random_uuid(),
 stripe_account_id text unique check (stripe_account_id ~ '^acct_[A-Za-z0-9]{8,}$'),
 created_at timestamptz not null default now()
);
create table public.shiftstack_sandbox_quote_proposals (
 quote_id text primary key default ('SS-' || gen_random_uuid()::text),
 post_id uuid not null unique references public.work_posts(id),
 owner_id uuid not null references auth.users(id),
 worker_id uuid not null references public.shiftstack_sandbox_verified_contractors(worker_id),
 description text not null check (length(btrim(description)) between 5 and 200),
 labor_cents integer not null check (labor_cents between 1000 and 999999),
 materials_cents integer not null check (materials_cents between 0 and 999999),
 created_at timestamptz not null default now(),
 check (labor_cents+materials_cents <= 999999),
 check (worker_id<>owner_id)
);
alter table public.shiftstack_sandbox_approved_quotes add column service_description text check (length(btrim(service_description)) between 5 and 200);
alter table public.shiftstack_sandbox_connect_sessions enable row level security;
alter table public.shiftstack_sandbox_quote_proposals enable row level security;
revoke all on public.shiftstack_sandbox_connect_sessions,public.shiftstack_sandbox_quote_proposals from public,anon,authenticated,service_role;
grant select,insert,update on public.shiftstack_sandbox_connect_sessions to service_role;
grant select,insert on public.shiftstack_sandbox_quote_proposals to service_role;
grant insert on public.shiftstack_sandbox_verified_contractors,public.shiftstack_sandbox_approved_quotes to service_role;

create function public.shiftstack_sandbox_workflow(p_user uuid,p_post uuid,p_action text,p_data jsonb default '{}'::jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare j public.work_posts%rowtype; c public.shiftstack_sandbox_connect_sessions%rowtype;
 v public.shiftstack_sandbox_verified_contractors%rowtype; q public.shiftstack_sandbox_quote_proposals%rowtype;
 approved boolean; l integer; m integer; d text; a text;
begin
 -- Only the authenticated server gateway may call this function. It supplies p_user from the verified access token.
 select * into j from public.work_posts where id=p_post for update;
 if not found or j.status<>'assigned' or j.assigned_worker_id is null
    or j.owner_id=j.assigned_worker_id or p_user is null
    or (p_user<>j.owner_id and p_user<>j.assigned_worker_id)
    or not exists(select 1 from public.work_applications where post_id=j.id and worker_id=j.assigned_worker_id and status='accepted')
 then return jsonb_build_object('error','Assigned job participant required'); end if;
 if p_action in ('begin','bind','verify','propose') and p_user<>j.assigned_worker_id
 then return jsonb_build_object('error','Assigned contractor required'); end if;
 if p_action='approve' and p_user<>j.owner_id
 then return jsonb_build_object('error','Job owner required'); end if;
 if p_action='begin' then
   insert into public.shiftstack_sandbox_connect_sessions(worker_id) values(p_user) on conflict(worker_id) do nothing;
   select * into c from public.shiftstack_sandbox_connect_sessions where worker_id=p_user;
   return jsonb_build_object('nonce',c.nonce,'account',c.stripe_account_id,'createdAt',c.created_at);
 elsif p_action='bind' then
   a:=p_data->>'account';
   if a is null or a !~ '^acct_[A-Za-z0-9]{8,}$' then return jsonb_build_object('error','Invalid account'); end if;
   update public.shiftstack_sandbox_connect_sessions set stripe_account_id=a
     where worker_id=p_user and nonce::text=p_data->>'nonce' and (stripe_account_id is null or stripe_account_id=a)
     returning * into c;
   if not found then return jsonb_build_object('error','Account binding mismatch'); end if;
   return jsonb_build_object('account',c.stripe_account_id);
 elsif p_action='verify' then
   select * into c from public.shiftstack_sandbox_connect_sessions where worker_id=p_user;
   if not found or c.stripe_account_id is null or c.stripe_account_id is distinct from p_data->>'account'
   then return jsonb_build_object('error','Account binding mismatch'); end if;
   insert into public.shiftstack_sandbox_verified_contractors(worker_id,stripe_account_id,verification_reference)
     values(p_user,c.stripe_account_id,'Stripe hosted sandbox onboarding / '||c.nonce::text)
     on conflict(worker_id) do nothing;
   select * into v from public.shiftstack_sandbox_verified_contractors where worker_id=p_user;
   if not v.active or v.stripe_account_id<>c.stripe_account_id then return jsonb_build_object('error','Contractor verification requires review'); end if;
   return jsonb_build_object('verified',true);
 elsif p_action='propose' then
   select * into v from public.shiftstack_sandbox_verified_contractors where worker_id=p_user and active;
   if not found then return jsonb_build_object('error','Complete Stripe onboarding first'); end if;
   if exists(select 1 from public.shiftstack_sandbox_invoices where post_id=j.id) then return jsonb_build_object('error','Invoice already exists for this job'); end if;
   if coalesce(p_data->>'labor','') !~ '^[0-9]{1,6}$' or coalesce(p_data->>'materials','') !~ '^[0-9]{1,6}$'
   then return jsonb_build_object('error','Invalid amounts'); end if;
   l:=(p_data->>'labor')::integer; m:=(p_data->>'materials')::integer; d:=btrim(p_data->>'description');
   if l<1000 or m<0 or l+m>999999 or d is null or length(d) not between 5 and 200 then return jsonb_build_object('error','Invalid quote'); end if;
   insert into public.shiftstack_sandbox_quote_proposals(post_id,owner_id,worker_id,description,labor_cents,materials_cents)
   values(j.id,j.owner_id,p_user,d,l,m) on conflict(post_id) do nothing returning * into q;
   if not found then return jsonb_build_object('error','A quote already exists; operator review required to change it'); end if;
 elsif p_action='approve' then
   select * into q from public.shiftstack_sandbox_quote_proposals where post_id=j.id and owner_id=p_user and worker_id=j.assigned_worker_id;
   if not found or q.quote_id is distinct from p_data->>'quoteId' then return jsonb_build_object('error','Quote not found or changed'); end if;
   if exists(select 1 from public.shiftstack_sandbox_invoices where post_id=j.id) then return jsonb_build_object('error','Invoice already exists for this job'); end if;
   if not exists(select 1 from public.shiftstack_sandbox_verified_contractors where worker_id=q.worker_id and active) then return jsonb_build_object('error','Contractor verification unavailable'); end if;
   insert into public.shiftstack_sandbox_approved_quotes(quote_id,post_id,owner_id,worker_id,labor_cents,materials_cents,approval_reference,service_description)
     values(q.quote_id,q.post_id,q.owner_id,q.worker_id,q.labor_cents,q.materials_cents,'Authenticated job owner approval',q.description)
     on conflict(post_id) do nothing;
   if not exists(select 1 from public.shiftstack_sandbox_approved_quotes where post_id=j.id and quote_id=q.quote_id and active)
   then return jsonb_build_object('error','Existing approval requires review'); end if;
 elsif p_action<>'status' then return jsonb_build_object('error','Unknown action'); end if;
 select * into q from public.shiftstack_sandbox_quote_proposals where post_id=j.id and owner_id=j.owner_id and worker_id=j.assigned_worker_id;
 select * into v from public.shiftstack_sandbox_verified_contractors where worker_id=j.assigned_worker_id and active;
 approved:=exists(select 1 from public.shiftstack_sandbox_approved_quotes where post_id=j.id and quote_id=q.quote_id and active);
 return jsonb_build_object('role',case when p_user=j.owner_id then 'owner' else 'worker' end,
  'contractorVerified',v.worker_id is not null,'approved',approved,'quote',case when q.quote_id is null then null else
  jsonb_build_object('id',q.quote_id,'description',q.description,'labor',q.labor_cents,'materials',q.materials_cents) end,
  'account',case when approved and p_user=j.owner_id then v.stripe_account_id else null end);
end $$;
revoke all on function public.shiftstack_sandbox_workflow(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.shiftstack_sandbox_workflow(uuid,uuid,text,jsonb) to service_role;

