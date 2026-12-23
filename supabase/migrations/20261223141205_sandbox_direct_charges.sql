-- Existing destination invoices keep their original routing for recovery.
-- Run in a transaction. Refuse to switch while a legacy checkout is outstanding.
set local lock_timeout = '3s';
lock table public.shiftstack_sandbox_payment_adjustment_events,
  public.shiftstack_sandbox_invoices in share row exclusive mode;
do $preflight$
begin
  if exists (select 1 from public.shiftstack_sandbox_invoices
             where status in ('creating','open','payment_failed')) then
    raise exception 'Resolve outstanding sandbox invoices before migrating';
  end if;
end $preflight$;

alter table public.shiftstack_sandbox_invoices
  add column charge_model text not null default 'destination'
    check (charge_model in ('destination','direct')),
  add constraint labor_only_fee check (platform_fee_cents = (labor_cents + 5) / 10);

-- Freeze new legacy reservations even if an old preview is still running.
create function public.shiftstack_direct_only() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' then
    if new.charge_model is distinct from 'direct' then raise exception 'Direct sandbox reservation required'; end if;
  elsif (new.charge_model,new.contractor_account_id,new.assigned_worker_id,new.post_id,new.quote_id)
    is distinct from (old.charge_model,old.contractor_account_id,old.assigned_worker_id,old.post_id,old.quote_id) then
    raise exception 'Sandbox routing is immutable';
  end if;
  return new;
end $$;
revoke all on function public.shiftstack_direct_only() from public, anon, authenticated;
create trigger direct_only before insert or update on public.shiftstack_sandbox_invoices
for each row execute function public.shiftstack_direct_only();

-- Lock the invoice in the same transaction as the adjustment receipt.
-- The existing invoice RPC never downgrades review_required on late events.
create function public.shiftstack_hold_adjustment() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  update public.shiftstack_sandbox_invoices
     set status='review_required', updated_at=now()
   where quote_id=new.quote_id and stripe_payment_intent_id=new.payment_intent_id
     and routing_verified_at is not null and amount_cents>=new.amount_cents;
  if not found then raise exception 'Adjustment routing mismatch'; end if;
  return new;
end $$;
revoke all on function public.shiftstack_hold_adjustment() from public, anon, authenticated;
create trigger hold_adjustment after insert on public.shiftstack_sandbox_payment_adjustment_events
for each row execute function public.shiftstack_hold_adjustment();

update public.shiftstack_sandbox_invoices i set status='review_required',updated_at=now()
where i.status <> 'review_required' and exists (select 1 from public.shiftstack_sandbox_payment_adjustment_events e
              where e.quote_id=i.quote_id);

comment on table public.shiftstack_sandbox_payment_adjustment_events is
  'Append-only sandbox evidence. Adjustments hold the matching invoice for review. Verify the current Stripe objects before resolving.';
