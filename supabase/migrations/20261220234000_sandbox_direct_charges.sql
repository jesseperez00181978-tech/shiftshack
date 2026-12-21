-- Existing destination invoices keep their original routing for recovery.
alter table public.shiftstack_sandbox_invoices
  add column charge_model text not null default 'destination'
    check (charge_model in ('destination','direct')),
  add constraint labor_only_fee check (platform_fee_cents = (labor_cents + 5) / 10) not valid;

-- Freeze new legacy reservations even if an old preview is still running.
create function public.shiftstack_direct_only() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if new.charge_model <> 'direct' then raise exception 'Direct sandbox reservation required'; end if;
  return new;
end $$;
revoke all on function public.shiftstack_direct_only() from public, anon, authenticated;
create trigger direct_only before insert on public.shiftstack_sandbox_invoices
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
where exists (select 1 from public.shiftstack_sandbox_payment_adjustment_events e
              where e.quote_id=i.quote_id);
