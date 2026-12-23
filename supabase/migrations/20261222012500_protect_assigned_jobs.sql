-- Keep accepted bookings and their cascading applications/messages intact.
alter policy "owners delete work" on public.work_posts
  using (owner_id = (select auth.uid()) and status='open' and assigned_worker_id is null);

-- Preserve the participant-only RPC from the private beta for clean installs.
CREATE OR REPLACE FUNCTION public.shiftstack_send_message(p_conversation_id uuid, p_body text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor uuid := auth.uid();
  v_convo public.work_conversations%rowtype;
  v_post public.work_posts%rowtype;
  v_message public.work_messages%rowtype;
  v_body text := btrim(coalesce(p_body, ''));
begin
  if v_actor is null then
    raise exception 'Sign in first';
  end if;
  if char_length(v_body) < 1 or char_length(v_body) > 3000 then
    raise exception 'Message must contain 1 to 3000 characters';
  end if;
  select * into v_convo from public.work_conversations where id = p_conversation_id;
  if not found or (v_actor <> v_convo.customer_id and v_actor <> v_convo.worker_id) then
    raise exception 'You are not part of this conversation';
  end if;
  select * into v_post from public.work_posts where id = v_convo.post_id;
  if not found or v_post.owner_id <> v_convo.customer_id
     or v_post.assigned_worker_id is distinct from v_convo.worker_id
     or v_post.status not in ('assigned', 'in_progress', 'completed') then
    raise exception 'Messaging is available only for an accepted contractor';
  end if;
  insert into public.work_messages(conversation_id,sender_id,body)
  values(p_conversation_id,v_actor,v_body)
  returning * into v_message;
  return jsonb_build_object('id',v_message.id,'conversation_id',v_message.conversation_id,
    'sender_id',v_message.sender_id,'body',v_message.body,'created_at',v_message.created_at);
end;
$function$;
revoke all on function public.shiftstack_send_message(uuid,text) from public, anon;
grant execute on function public.shiftstack_send_message(uuid,text) to authenticated;
