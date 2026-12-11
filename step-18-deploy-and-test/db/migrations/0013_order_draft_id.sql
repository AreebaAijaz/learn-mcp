-- 0013_order_draft_id
--
-- DRAFT ORDERS (step 11): submit_draft saves a draft order that the user built
-- over several messages in their UserState Durable Object. Each draft has a
-- random ID, and the order it becomes keeps that ID here.
--
-- Why: submit_draft saves the order in Neon FIRST and only then clears the
-- draft in the Durable Object. If the Worker fails between those two steps,
-- the draft is still there and the user (or the model) retries. The retry
-- finds the order that already carries this draft ID and returns it instead
-- of saving a second one. The unique index below also stops two submits of
-- the same draft at the same moment: the second one's INSERT fails, and it
-- reads back the first one's order.
--
-- NULL for orders made any other way (create_order, the form, imports).
-- The connector role already has INSERT and SELECT on orders (0006, 0005), and
-- row-level security on orders (0007) covers the new column with no change.
-- Runs on every tenant database (npm run db:migrate:all).

ALTER TABLE public.orders ADD COLUMN draft_id uuid;

COMMENT ON COLUMN public.orders.draft_id IS
  'The UserState draft this order was submitted from (submit_draft), so a retried submit never saves it twice. NULL for orders made any other way.';

CREATE UNIQUE INDEX orders_org_draft_id_key ON public.orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
