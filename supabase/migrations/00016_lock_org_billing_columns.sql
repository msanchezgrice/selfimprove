-- 00016_lock_org_billing_columns.sql
--
-- SECURITY FIX: org members could grant themselves a paid plan.
--
-- The hole
-- --------
-- 00001 created
--
--   create policy "orgs_update" on orgs for update
--     using (id in (select user_org_ids()));
--
-- and nothing ever narrowed the table privileges, so the `authenticated` role
-- kept UPDATE on every column of `orgs`. Row level security only decides WHICH
-- ROWS a user may touch, never which columns. Any signed-in user holding the
-- public anon key could therefore call PostgREST directly:
--
--   PATCH /rest/v1/orgs?id=eq.<their org id>   {"tier": "autonomous"}
--
-- and move their own org onto the $199 plan without paying, or rewrite
-- `stripe_customer_id` / `stripe_subscription_id` to detach the org from its
-- real subscription.
--
-- The fix
-- -------
-- 1. Revoke UPDATE on `orgs` from `authenticated` and `anon`.
-- 2. Re-grant column-level UPDATE only for columns members edit with their own
--    session. Today that set is EMPTY: every write to `orgs` in src/ goes
--    through the service-role client (signup and CLI init insert the row; the
--    Stripe checkout route and Stripe webhook write the billing columns), so
--    nothing is re-granted. To let members edit a column later, add e.g.
--
--      grant update (name) on table public.orgs to authenticated;
--
--    in a new migration. NEVER grant `tier`, `stripe_customer_id` or
--    `stripe_subscription_id`: those are written only by server code using the
--    service role, which is not subject to these grants or to RLS.
-- 3. Recreate "orgs_update" with an explicit WITH CHECK, so that if a column is
--    granted later a member still cannot move a row out of their own orgs.
--    (Postgres already reuses USING as the check when WITH CHECK is omitted;
--    this makes the intent explicit rather than changing behaviour.)
--
-- Deploy order
-- ------------
-- Deploy the application code from the same change FIRST. Older code wrote
-- `stripe_customer_id` from the checkout route with the user's session, and
-- that write is rejected once this migration is in place (checkout for a
-- first-time customer would fail with "Unable to save billing customer").
--
-- THIS MIGRATION IS NOT APPLIED AUTOMATICALLY. It must be applied to the
-- production database by hand, and until it is, the hole above is open in
-- production regardless of what the application code does.
--
-- After applying, also audit for orgs that already exploited it: any org with
-- a paid `tier` and no `stripe_subscription_id` that was not comped on purpose.
--
--   select id, name, tier, stripe_customer_id, updated_at
--   from public.orgs
--   where tier <> 'free' and stripe_subscription_id is null;
--
-- Idempotent: safe to run any number of times. If it is interrupted part-way
-- it fails closed (no UPDATE privilege and/or no UPDATE policy).

revoke update on table public.orgs from authenticated, anon;

-- (No column-level re-grant: see step 2 above.)

drop policy if exists "orgs_update" on public.orgs;

create policy "orgs_update" on public.orgs for update
  using (id in (select user_org_ids()))
  with check (id in (select user_org_ids()));

-- Refuse to report success unless the billing columns really are locked. A
-- REVOKE only removes privileges granted by the role running it, so it can
-- "succeed" while a grant made by another role is still in force.
do $$
declare
  r text;
  c text;
begin
  foreach r in array array['authenticated', 'anon'] loop
    foreach c in array array['tier', 'stripe_customer_id', 'stripe_subscription_id'] loop
      if has_column_privilege(r, 'public.orgs', c, 'UPDATE') then
        raise exception
          'orgs.% is still writable by role "%": billing columns are NOT locked', c, r;
      end if;
    end loop;
  end loop;
end
$$;
