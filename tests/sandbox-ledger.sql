do $grants$
begin
 assert not has_table_privilege('anon','public.shiftstack_sandbox_invoices','select');
 assert not has_table_privilege('authenticated','public.shiftstack_sandbox_invoices','insert');
 assert not has_table_privilege('authenticated','public.shiftstack_sandbox_payment_adjustment_events','update');
 assert not has_function_privilege('anon','public.shiftstack_decide_application(uuid,text)','execute');
 assert has_function_privilege('authenticated','public.shiftstack_decide_application(uuid,text)','execute');
 assert not has_function_privilege('authenticated','public.shiftstack_sandbox_workflow(uuid,uuid,text,jsonb)','execute');
end $grants$;
do $test$
declare
 owner_id uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid(); job uuid:=gen_random_uuid();
 app uuid:=gen_random_uuid(); result jsonb; q text; acct text:='acct_TEST12345678';
begin
 insert into auth.users values(owner_id),(worker); insert into public.profiles values(worker);
 insert into public.work_posts values(job,owner_id,null,'open');
 insert into public.work_applications values(app,job,worker,'sent');
 perform set_config('request.jwt.claim.sub',worker::text,true);
 begin
   perform public.shiftstack_decide_application(app,'accepted');
   raise exception 'worker assigned self';
 exception when others then if sqlerrm <> 'Only the job owner can review this application' then raise; end if; end;
 perform set_config('request.jwt.claim.sub',owner_id::text,true);
 perform public.shiftstack_decide_application(app,'accepted');
 assert (select count(*)=1 from public.work_conversations);
 result:=public.shiftstack_sandbox_workflow(worker,job,'begin');
 perform public.shiftstack_sandbox_workflow(worker,job,'bind',jsonb_build_object('account',acct,'nonce',result->>'nonce'));
 result:=public.shiftstack_sandbox_workflow(worker,job,'verify',jsonb_build_object('account',acct));
 assert result->>'verified'='true';
 result:=public.shiftstack_sandbox_workflow(worker,job,'propose','{"labor":10000,"materials":5000,"description":"Yard cleanup"}');
 q:=result#>>'{quote,id}';
 assert q is not null;
 assert public.shiftstack_sandbox_workflow(worker,job,'approve',jsonb_build_object('quoteId',q)) ? 'error';
 result:=public.shiftstack_sandbox_workflow(owner_id,job,'approve',jsonb_build_object('quoteId',q));
 assert result->>'approved'='true';
 insert into public.shiftstack_sandbox_invoices(quote_id,post_id,assigned_worker_id,contractor_account_id,customer_email_hash,labor_cents,materials_cents,amount_cents,platform_fee_cents,charge_model)
 values(q,job,worker,acct,repeat('a',64),10000,5000,15000,1000,'direct');
 begin
   update public.shiftstack_sandbox_invoices set platform_fee_cents=1500 where quote_id=q;
   raise exception 'materials commission accepted';
 exception when check_violation then null; end;
 begin
   insert into public.shiftstack_sandbox_invoices select * from public.shiftstack_sandbox_invoices where quote_id=q;
   raise exception 'duplicate invoice accepted';
 exception when unique_violation then null; end;
 update public.shiftstack_sandbox_invoices set stripe_invoice_id='in_test',stripe_payment_intent_id='pi_test',routing_verified_at=now(),status='open' where quote_id=q;
 for i in 1..2 loop
   result:=public.shiftstack_apply_invoice_event('evt_test',q,'in_test','invoice.paid','paid',15000,15000,1000,1797000000,null,'usd',false);
   assert result->>'status'='paid' and (result->>'duplicate')::boolean=(i=2);
 end loop;
 insert into public.shiftstack_sandbox_payment_adjustment_events(event_id,quote_id,payment_intent_id,event_type,object_id,amount_cents,object_status,event_created)
 values('evt_refund',q,'pi_test','charge.refunded','ch_test',15000,'refunded',1797000001);
 result:=public.shiftstack_apply_invoice_event('evt_late',q,'in_test','invoice.paid','paid',15000,15000,1000,1797000000,null,'usd',false);
 assert result->>'status'='review_required';
 update public.shiftstack_sandbox_invoices set status='paid' where quote_id=q;
 for i in 1..2 loop
 insert into public.shiftstack_sandbox_payment_adjustment_events(event_id,quote_id,payment_intent_id,event_type,object_id,amount_cents,object_status,event_created)
 values('evt_dispute',q,'pi_test','charge.dispute.created','dp_test',5000,'needs_response',1797000002) on conflict(event_id) do nothing;
 end loop;
 begin
   insert into public.shiftstack_sandbox_payment_adjustment_events(event_id,quote_id,payment_intent_id,event_type,object_id,amount_cents,object_status,event_created)
   values('evt_wrong',q,'pi_legacy','charge.refunded','ch_other',9500,'refunded',1797000004);
   raise exception 'unrelated adjustment accepted';
 exception when others then if sqlerrm <> 'Adjustment routing mismatch' then raise; end if; end;
 assert (select status='review_required' from public.shiftstack_sandbox_invoices where quote_id=q);
 assert (select count(*)=2 from public.shiftstack_sandbox_payment_adjustment_events where quote_id=q);
end $test$;
select 'booking, approval, invoice replay, refund, late event and dispute passed' as outcome;
rollback;