-- L'Étoile du Liban — Stripe payment fields on orders.
-- Run after customer_accounts.sql. Applied via the Supabase Management API.

alter table orders add column if not exists paid boolean not null default false;
alter table orders add column if not exists payment_intent_id text;

-- Fast lookup from the webhook.
create index if not exists orders_payment_intent_id_idx on orders (payment_intent_id);

-- The existing status check already allows 'confirmed', which we use as the
-- "paid" status. No constraint change needed.
