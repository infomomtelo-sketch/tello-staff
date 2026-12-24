-- Tello Staff: an email address for each staff member. Run once in the Supabase
-- SQL editor. Adds one empty column; changes no existing data. Safe to re-run.
alter table public.tello_staff_members add column if not exists email text;
