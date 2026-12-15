
-- Sandbox-only ShiftStack physical-contractor invoice ledger.
-- Private tables have no browser grants. All writes are server-side.
create table if not exists public.shiftstack_payment_runtime (
  id smallint primary key default 1 check (id = 1),
  ledger_token_sha256 text not null check (ledger_token_sha256 ~ '^[0-9a-f]{64}$'),
  stripe_webhook_secret text,
  webhook_endpoint_id text,
  updated_at timestamptz not null default now()
);

create table if not exists public.shiftstack_sandbox_invoices (
  quote_id text primary key check (quote_id ~ '^[a-zA-Z0-9_-]{8,64}$'),
  post_id uuid not null unique references public.work_posts(id),
  assigned_worker_id uuid not null references public.profiles(id),
  contractor_account_id text not null check (contractor_account_id ~ '^acct_[A-Za-z0-9]{8,}$'),
  customer_email_hash text not null check (customer_email_hash ~ '^[0-9a-f]{64}$'),
  stripe_customer_id text,
  stripe_invoice_id text unique,
  currency text not null default 'usd' check (currency = 'usd'),
  labor_cents integer not null check (labor_cents >= 1000),
  materials_cents integer not null check (materials_cents >= 0),
  amount_cents integer not null check (amount_cents = labor_cents + materials_cents and amount_cents <= 999999),
  platform_fee_cents integer not null check (platform_fee_cents >= 0 and platform_fee_cents <= labor_cents),
  status text not null default 'creating' check (status in ('creating','open','payment_failed','paid','void','uncollectible','review_required')),
  last_event_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.shiftstack_stripe_receipts (
  event_id text primary key check (event_id ~ '^evt_[a-zA-Z0-9]+$'),
  quote_id text not null references public.shiftstack_sandbox_invoices(quote_id),
  stripe_invoice_id text not null,
  event_type text not null,
  observed_invoice_status text not null,
  applied_status text not null,
  stripe_event_created timestamptz not null,
  processed_at timestamptz not null default now()
);

alter table public.shiftstack_payment_runtime enable row level security;
alter table public.shiftstack_sandbox_invoices enable row level security;
alter table public.shiftstack_stripe_receipts enable row level security;

revoke all on public.shiftstack_payment_runtime, public.shiftstack_sandbox_invoices, public.shiftstack_stripe_receipts from public, anon, authenticated;
grant select, insert, update on public.shiftstack_payment_runtime, public.shiftstack_sandbox_invoices, public.shiftstack_stripe_receipts to service_role;

-- Atomic event de-duplication and invoice reconciliation. Invoker only, service_role only.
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
     or p_event_type not in ('invoice.finalized','invoice.paid','invoice.payment_failed','invoice.voided','invoice.marked_uncollectible')
  then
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

  insert into public.shiftstack_stripe_receipts (
    event_id, quote_id, stripe_invoice_id, event_type,
    observed_invoice_status, applied_status, stripe_event_created
  ) values (
    p_event_id, p_quote_id, p_invoice_id, p_event_type,
    coalesce(p_invoice_status,''), v_invoice.status, to_timestamp(p_event_created)
  ) on conflict (event_id) do nothing;
  get diagnostics v_count = row_count;
  if v_count = 0 then
    return jsonb_build_object('duplicate', true, 'status', v_invoice.status);
  end if;

  v_mismatch :=
    p_currency is distinct from v_invoice.currency
    or p_total_cents is distinct from v_invoice.amount_cents
    or p_destination_account is distinct from v_invoice.contractor_account_id
    or p_fee_cents is distinct from v_invoice.platform_fee_cents;

  v_next := v_invoice.status;
  if v_mismatch then
    v_next := 'review_required';
  elsif v_invoice.status = 'review_required' then
    v_next := 'review_required';
  elsif p_event_type = 'invoice.paid' then
    if p_invoice_status = 'paid'
       and p_amount_paid_cents = v_invoice.amount_cents
       and coalesce(p_paid_out_of_band,false) = false then
      v_next := 'paid';
    else
      v_next := 'review_required';
    end if;
  elsif v_invoice.status = 'paid' then
    -- Delayed events must never demote a confirmed payment.
    v_next := 'paid';
  elsif p_event_type = 'invoice.voided' then
    v_next := 'void';
  elsif p_event_type = 'invoice.marked_uncollectible' then
    v_next := 'uncollectible';
  elsif p_event_type = 'invoice.payment_failed' then
    if v_invoice.status not in ('void','uncollectible') then v_next := 'payment_failed'; end if;
  elsif p_event_type = 'invoice.finalized' then
    if v_invoice.status = 'creating' then v_next := 'open'; end if;
  end if;

  update public.shiftstack_sandbox_invoices
     set status = v_next, last_event_id = p_event_id, updated_at = now()
   where quote_id = p_quote_id;
  update public.shiftstack_stripe_receipts
     set applied_status = v_next
   where event_id = p_event_id;
  return jsonb_build_object('duplicate', false, 'status', v_next);
end;
$$;
revoke all on function public.shiftstack_apply_invoice_event(text,text,text,text,text,integer,integer,integer,bigint,text,text,boolean) from public,anon,authenticated;
grant execute on function public.shiftstack_apply_invoice_event(text,text,text,text,text,integer,integer,integer,bigint,text,text,boolean) to service_role;
