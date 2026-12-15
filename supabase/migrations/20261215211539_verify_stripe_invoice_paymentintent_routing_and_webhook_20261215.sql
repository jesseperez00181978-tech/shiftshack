-- Stripe invoices omit routing data. Persist routing verified from PaymentIntent before accepting signed webhook status.
alter table public.shiftstack_sandbox_invoices
  add column if not exists stripe_payment_intent_id text unique,
  add column if not exists routing_verified_at timestamptz;
alter table public.shiftstack_sandbox_invoices
  add constraint shiftstack_invoice_open_requires_verified_routing
  check (status not in ('open','paid','payment_failed','void','uncollectible')
    or (stripe_invoice_id is not null and stripe_payment_intent_id is not null and routing_verified_at is not null));
create or replace function public.shiftstack_apply_invoice_event(
  p_event_id text, p_quote_id text, p_invoice_id text, p_event_type text,
  p_invoice_status text, p_total_cents integer, p_amount_paid_cents integer,
  p_fee_cents integer, p_event_created bigint, p_destination_account text,
  p_currency text, p_paid_out_of_band boolean
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_invoice public.shiftstack_sandbox_invoices%rowtype;
  v_count integer;
  v_next text;
  v_mismatch boolean;
begin
  if p_event_id !~ '^evt_[a-zA-Z0-9]+$'
    or p_event_created is null or p_event_created < 1500000000
    or p_event_type not in (
      'invoice.finalized','invoice.paid','invoice.payment_failed',
      'invoice.voided','invoice.marked_uncollectible'
    ) then
    raise exception 'Unsupported Stripe sandbox invoice event';
  end if;
  select * into v_invoice from public.shiftstack_sandbox_invoices
    where quote_id = p_quote_id for update;
  if not found or v_invoice.stripe_invoice_id is null then
    raise exception 'Invoice not registered; retry later';
  end if;
  if v_invoice.stripe_invoice_id is distinct from p_invoice_id then
    raise exception 'Stripe invoice does not match registered quote';
  end if;
  if v_invoice.stripe_payment_intent_id is null or v_invoice.routing_verified_at is null then
    raise exception 'Stripe PaymentIntent routing has not been verified';
  end if;
  insert into public.shiftstack_stripe_receipts(
    event_id,quote_id,stripe_invoice_id,event_type,
    observed_invoice_status,applied_status,stripe_event_created
  ) values (
    p_event_id,p_quote_id,p_invoice_id,p_event_type,
    coalesce(p_invoice_status,''),v_invoice.status,to_timestamp(p_event_created)
  ) on conflict (event_id) do nothing;
  get diagnostics v_count = row_count;
  if v_count = 0 then
    return jsonb_build_object('duplicate',true,'status',v_invoice.status);
  end if;
  v_mismatch :=
    p_currency is distinct from v_invoice.currency
    or p_total_cents is distinct from v_invoice.amount_cents
    or (p_destination_account is not null
        and p_destination_account is distinct from v_invoice.contractor_account_id)
    or (p_fee_cents is not null
        and p_fee_cents is distinct from v_invoice.platform_fee_cents);
  v_next := v_invoice.status;
  if v_mismatch or v_invoice.status = 'review_required' then
    v_next := 'review_required';
  elsif p_event_type = 'invoice.paid' then
    if p_invoice_status = 'paid'
       and p_amount_paid_cents = v_invoice.amount_cents
       and p_paid_out_of_band is false then
      v_next := 'paid';
    else
      v_next := 'review_required';
    end if;
  elsif v_invoice.status = 'paid' then
    v_next := 'paid';
  elsif p_event_type = 'invoice.voided' then
    v_next := 'void';
  elsif p_event_type = 'invoice.marked_uncollectible' then
    v_next := 'uncollectible';
  elsif p_event_type = 'invoice.payment_failed' then
    if v_invoice.status not in ('void','uncollectible') then
      v_next := 'payment_failed';
    end if;
  elsif p_event_type = 'invoice.finalized' then
    if v_invoice.status = 'creating' then v_next := 'open'; end if;
  end if;
  update public.shiftstack_sandbox_invoices
     set status = v_next,last_event_id = p_event_id,updated_at = now()
   where quote_id = p_quote_id;
  update public.shiftstack_stripe_receipts set applied_status = v_next where event_id = p_event_id;
  return jsonb_build_object('duplicate',false,'status',v_next);
end;
$$;
revoke all on function public.shiftstack_apply_invoice_event(text,text,text,text,text,integer,integer,integer,bigint,text,text,boolean)
  from public,anon,authenticated;
grant execute on function public.shiftstack_apply_invoice_event(text,text,text,text,text,integer,integer,integer,bigint,text,text,boolean) to service_role;