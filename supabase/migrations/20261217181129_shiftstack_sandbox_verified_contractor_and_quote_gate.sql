-- Sandbox only: operator-verified contractor and agreed quote authorization.
create table public.shiftstack_sandbox_verified_contractors (
 worker_id uuid primary key references auth.users(id),
 stripe_account_id text not null unique check (stripe_account_id ~ '^acct_[A-Za-z0-9]{8,}$'),
 verified_at timestamptz not null default now(),
 verification_reference text not null check (length(btrim(verification_reference)) between 8 and 240),
 active boolean not null default true
);
create table public.shiftstack_sandbox_approved_quotes (
 quote_id text primary key check (quote_id ~ '^[A-Za-z0-9_-]{8,64}$'),
 post_id uuid not null unique references public.work_posts(id),
 owner_id uuid not null references auth.users(id),
 worker_id uuid not null references public.shiftstack_sandbox_verified_contractors(worker_id),
 labor_cents integer not null check (labor_cents between 1000 and 999999),
 materials_cents integer not null check (materials_cents between 0 and 999999),
 approved_at timestamptz not null default now(),
 approval_reference text not null check (length(btrim(approval_reference)) between 8 and 240),
 active boolean not null default true,
 check (labor_cents + materials_cents <= 999999),
 check (owner_id <> worker_id)
);
alter table public.shiftstack_sandbox_verified_contractors enable row level security;
alter table public.shiftstack_sandbox_approved_quotes enable row level security;
revoke all on public.shiftstack_sandbox_verified_contractors, public.shiftstack_sandbox_approved_quotes from public, anon, authenticated, service_role;
grant select on public.shiftstack_sandbox_verified_contractors, public.shiftstack_sandbox_approved_quotes to service_role;

create function public.shiftstack_guard_sandbox_invoice_reservation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
 if not exists (
   select 1
   from public.shiftstack_sandbox_approved_quotes q
   join public.shiftstack_sandbox_verified_contractors c on c.worker_id=q.worker_id
   join public.work_posts p on p.id=q.post_id
   where q.quote_id=new.quote_id and q.post_id=new.post_id
     and q.worker_id=new.assigned_worker_id
     and q.labor_cents=new.labor_cents and q.materials_cents=new.materials_cents
     and q.active and c.active and c.stripe_account_id=new.contractor_account_id
     and p.owner_id=q.owner_id and p.assigned_worker_id=q.worker_id and p.status='assigned'
     and exists (select 1 from public.work_applications a where a.post_id=p.id and a.worker_id=q.worker_id and a.status='accepted')
 ) then
   raise exception using errcode='23514', message='Sandbox invoice requires verified contractor and operator-approved exact quote.';
 end if;
 return new;
end;
$$;
revoke all on function public.shiftstack_guard_sandbox_invoice_reservation() from public, anon, authenticated;
grant execute on function public.shiftstack_guard_sandbox_invoice_reservation() to service_role;
create trigger shiftstack_require_sandbox_quote_authorization
before insert on public.shiftstack_sandbox_invoices
for each row execute function public.shiftstack_guard_sandbox_invoice_reservation();
comment on table public.shiftstack_sandbox_verified_contractors is 'Sandbox only. Operator records independent worker ownership of the connected Stripe test account. Never trust a buyer-supplied account ID.';
comment on table public.shiftstack_sandbox_approved_quotes is 'Sandbox only. Operator records independently confirmed agreed labor and materials amounts for the assigned job. Do not populate from an invoice request alone.';
