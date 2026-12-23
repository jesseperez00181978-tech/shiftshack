-- Only for an isolated payment sandbox. Keep the original audit rows intact.
-- Store a digest of the signed event, never its full customer or billing payload.
create table public.shiftstack_sandbox_event_bindings (
  event_id text primary key check (event_id ~ '^evt_[A-Za-z0-9]+$'),
  quote_id text not null references public.shiftstack_sandbox_invoices(quote_id),
  event_type text not null,
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$')
);
alter table public.shiftstack_sandbox_event_bindings enable row level security;
revoke all on public.shiftstack_sandbox_event_bindings from public, anon, authenticated, service_role;
grant select, insert on public.shiftstack_sandbox_event_bindings to service_role;

-- The binding, receipt and invoice state change commit or roll back together.
-- A retry can observe a later review hold, but cannot remove it or post a second credit.
create function public.shiftstack_record_sandbox_event(
  p_event_id text, p_quote_id text, p_event_type text, p_account text,
  p_digest text, p_created bigint, p_details jsonb, p_replay_only boolean
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  invoice public.shiftstack_sandbox_invoices%rowtype;
  binding public.shiftstack_sandbox_event_bindings%rowtype;
  result jsonb;
begin
  select * into invoice from public.shiftstack_sandbox_invoices
   where quote_id=p_quote_id for update;
  if not found or invoice.routing_verified_at is null or invoice.stripe_invoice_id is null
     or (invoice.charge_model='direct' and p_account is distinct from invoice.contractor_account_id)
     or (invoice.charge_model='destination' and p_account is not null)
  then return '{"conflict":true}'::jsonb; end if;

  select * into binding from public.shiftstack_sandbox_event_bindings where event_id=p_event_id;
  if found then
    if (binding.quote_id,binding.event_type,binding.payload_sha256)
       is distinct from (p_quote_id,p_event_type,p_digest)
    then return '{"conflict":true}'::jsonb; end if;
    return jsonb_build_object('duplicate',true,'status',invoice.status);
  end if;
  -- No recorded digest on legacy deliveries. Never guess what was signed.
  if p_replay_only is distinct from false
     or exists(select from public.shiftstack_stripe_receipts where event_id=p_event_id)
     or exists(select from public.shiftstack_sandbox_payment_adjustment_events where event_id=p_event_id)
  then return '{"conflict":true}'::jsonb; end if;

  insert into public.shiftstack_sandbox_event_bindings(event_id,quote_id,event_type,payload_sha256)
    values(p_event_id,p_quote_id,p_event_type,p_digest) on conflict(event_id) do nothing;
  if not found then return '{"conflict":true}'::jsonb; end if;

  if p_event_type like 'invoice.%' then
    result:=public.shiftstack_apply_invoice_event(
      p_event_id,p_quote_id,p_details->>'invoice_id',p_event_type,p_details->>'status',
      (p_details->>'total')::int,(p_details->>'amount_paid')::int,
      (p_details->>'fee')::int,p_created,p_details->>'destination',
      p_details->>'currency',(p_details->>'paid_out_of_band')::boolean
    );
    if (result->>'duplicate')::boolean is distinct from false then
      raise exception 'Concurrent unbound receipt';
    end if;
    return result;
  end if;

  insert into public.shiftstack_sandbox_payment_adjustment_events
    (event_id,quote_id,payment_intent_id,event_type,object_id,amount_cents,object_status,event_created)
    values(p_event_id,p_quote_id,p_details->>'payment_intent_id',p_event_type,
           p_details->>'object_id',(p_details->>'amount_cents')::int,p_details->>'object_status',p_created);
  -- hold_adjustment rejects any PI mismatch and places the invoice under review.
  return '{"duplicate":false,"status":"review_required"}'::jsonb;
end $$;
revoke all on function public.shiftstack_record_sandbox_event(text,text,text,text,text,bigint,jsonb,boolean)
  from public,anon,authenticated;
grant execute on function public.shiftstack_record_sandbox_event(text,text,text,text,text,bigint,jsonb,boolean)
  to service_role;
