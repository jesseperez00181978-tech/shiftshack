create table public.shiftstack_sandbox_payment_adjustment_events (
 event_id text primary key check (event_id ~ '^evt_[A-Za-z0-9]+$'),
 quote_id text not null references public.shiftstack_sandbox_invoices(quote_id),
 payment_intent_id text not null check (payment_intent_id ~ '^pi_[A-Za-z0-9]+$'),
 event_type text not null check (event_type in ('charge.refunded','refund.created','refund.updated','refund.failed','charge.dispute.created','charge.dispute.updated','charge.dispute.closed','charge.dispute.funds_withdrawn','charge.dispute.funds_reinstated')),
 object_id text not null check (object_id ~ '^(ch|re|dp)_[A-Za-z0-9]+$'),
 amount_cents integer not null check (amount_cents >= 0 and amount_cents <= 999999),
 object_status text not null check (length(object_status) between 1 and 64),
 event_created bigint not null check (event_created > 0),
 received_at timestamptz not null default now()
);
alter table public.shiftstack_sandbox_payment_adjustment_events enable row level security;
revoke all on public.shiftstack_sandbox_payment_adjustment_events from public, anon, authenticated, service_role;
grant select, insert on public.shiftstack_sandbox_payment_adjustment_events to service_role;
create index shiftstack_sandbox_adjustment_quote_idx on public.shiftstack_sandbox_payment_adjustment_events(quote_id,event_created);
comment on table public.shiftstack_sandbox_payment_adjustment_events is 'Append-only sandbox refund and dispute event evidence. Never changes invoice paid status or represents real money. Reconcile current Stripe objects before acting.';
