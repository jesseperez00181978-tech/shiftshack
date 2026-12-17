-- Applied to ShiftStack Supabase on 2026-12-15 (migration 20261215172838).
-- Public marketplace launch remains OFF. This only narrows the database privileges.
-- Supabase's default full-table grants include TRUNCATE, which bypasses RLS.
-- All five tables already have RLS enabled and their policies remain in place.

revoke all privileges on table
  public.profiles,
  public.work_posts,
  public.work_applications,
  public.work_conversations,
  public.work_messages
from public, anon, authenticated;

-- Users can read profiles, edit only their own profile (RLS), and cannot
-- grant themselves ratings or modify review counts.
grant select on table public.profiles to authenticated;
grant insert (
  id, display_name, role, base_location, travel_radius_miles,
  availability, work_types, categories, skills, bio
) on table public.profiles to authenticated;
grant update (
  id, display_name, role, base_location, travel_radius_miles,
  availability, work_types, categories, skills, bio
) on table public.profiles to authenticated;

-- New work posts start open and unassigned. Assignment and status
-- transitions need a separately verified backend workflow.
grant select, delete on table public.work_posts to authenticated;
grant insert (
  owner_id, poster_type, work_type, title, category, location,
  budget, pay_type, work_date, tools, materials, description
) on table public.work_posts to authenticated;

-- A user cannot insert an 'accepted' or 'shortlisted' application.
-- Only the default 'sent' status may be used through this client flow.
grant select on table public.work_applications to authenticated;
grant insert (
  post_id, worker_id, kind, message, estimate_amount
) on table public.work_applications to authenticated;

-- Messaging is read-only until confirmed bookings and participant
-- authorizations are implemented and tested. Current UI does not use chat.
grant select on table public.work_conversations, public.work_messages to authenticated;

-- Unrelated users may browse open listings, not assigned/completed listings.
drop policy if exists "signed-in users read open work" on public.work_posts;
create policy "signed-in users read open work"
on public.work_posts for select to authenticated
using (
  status = 'open'
  or owner_id = (select auth.uid())
  or assigned_worker_id = (select auth.uid())
);

-- No keys, payments, user rows, or production release flags are changed.
