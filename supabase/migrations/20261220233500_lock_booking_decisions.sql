CREATE OR REPLACE FUNCTION public.shiftstack_decide_application(p_application_id uuid, p_decision text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor uuid := auth.uid();
  v_app public.work_applications%rowtype;
  v_post public.work_posts%rowtype;
begin
  if v_actor is null then
    raise exception 'Sign in first';
  end if;
  if p_decision not in ('accepted', 'rejected') or p_decision is null then
    raise exception 'Invalid application decision';
  end if;
  select * into v_app from public.work_applications
    where id = p_application_id;
  if not found then
    raise exception 'Application not found';
  end if;
  select * into v_post from public.work_posts
    where id = v_app.post_id for update;
  if not found or v_post.owner_id is distinct from v_actor then
    raise exception 'Only the job owner can review this application';
  end if;
  if v_post.status <> 'open' then
    raise exception 'This job is no longer open';
  end if;
  -- Lock the parent first, then recheck eligibility after concurrent decisions.
  select * into v_app from public.work_applications
    where id=p_application_id and post_id=v_post.id for update;
  if not found or v_app.worker_id is null or v_app.worker_id=v_actor then
    raise exception 'Ineligible application';
  end if;
  if v_app.status not in ('sent', 'shortlisted') then
    raise exception 'This application has already been reviewed';
  end if;
  if p_decision = 'accepted' then
    update public.work_posts
       set status = 'assigned', assigned_worker_id = v_app.worker_id, updated_at = now()
     where id = v_post.id;
    update public.work_applications
       set status = 'accepted', updated_at = now()
     where id = v_app.id;
    update public.work_applications
       set status = 'rejected', updated_at = now()
     where post_id = v_post.id and id <> v_app.id
       and status in ('sent', 'shortlisted');
    insert into public.work_conversations (post_id, customer_id, worker_id)
    values (v_post.id, v_post.owner_id, v_app.worker_id)
    on conflict (post_id, customer_id, worker_id) do nothing;
  else
    update public.work_applications
       set status = 'rejected', updated_at = now()
     where id = v_app.id;
  end if;
  return jsonb_build_object(
    'application_id', v_app.id, 'post_id', v_post.id,
    'status', p_decision
  );
end;
$function$;
revoke all on function public.shiftstack_decide_application(uuid,text) from public,anon;
grant execute on function public.shiftstack_decide_application(uuid,text) to authenticated;
