import { supabaseHeaders } from "../_lib/supabase.js";
import { stripeRequest, toCents } from "../_lib/stripe.js";

// Public: create a Stripe PaymentIntent for a cart, and a matching pending
// order. The amount is recomputed here from the products table and the
// server-side shipping rate — the browser cannot dictate what gets charged.
export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ error: "Server is not configured." }, 500);
  }
  if (!env.STRIPE_SECRET_KEY) {
    return json({ error: "Payments are not configured." }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) return json({ error: "Your cart is empty." }, 400);

  for (const field of ["customer_name", "customer_email", "shipping_address"]) {
    if (!body[field]) return json({ error: `Missing required field: ${field}` }, 400);
  }

  // Collapse to id -> qty, ignoring any client-supplied price/name. Product
  // ids must be UUIDs — this both rejects garbage and keeps the id safe to
  // interpolate into the PostgREST `in.(...)` filter below.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const qtyById = new Map();
  for (const item of items) {
    const id = item && item.id;
    const qty = Math.floor(Number(item && item.qty));
    if (typeof id !== "string" || !UUID_RE.test(id) || !Number.isFinite(qty) || qty < 1) {
      return json({ error: "Invalid cart contents." }, 400);
    }
    qtyById.set(id, (qtyById.get(id) || 0) + qty);
  }

  // Authoritative prices + shipping rate from the database, fetched in parallel.
  const ids = [...qtyById.keys()];
  const inList = ids.map((id) => `"${id}"`).join(",");
  const [prodRes, shipRes] = await Promise.all([
    fetch(`${env.SUPABASE_URL}/rest/v1/products?id=in.(${inList})&select=id,name,price`, {
      headers: supabaseHeaders(env),
    }),
    fetch(`${env.SUPABASE_URL}/rest/v1/site_settings?key=eq.shipping_rate&select=number_value`, {
      headers: supabaseHeaders(env),
    }),
  ]);

  const products = await prodRes.json();
  if (!prodRes.ok || !Array.isArray(products)) {
    return json({ error: "Could not verify product pricing." }, 502);
  }

  const priceById = new Map(products.map((p) => [p.id, p]));
  const lineItems = [];
  let subtotal = 0;
  for (const [id, qty] of qtyById) {
    const product = priceById.get(id);
    if (!product) return json({ error: "A product in your cart no longer exists." }, 409);
    if (product.price === null || product.price === undefined) {
      return json({ error: `"${product.name}" is not available for online purchase.` }, 409);
    }
    const price = Number(product.price);
    subtotal += price * qty;
    lineItems.push({ id, name: product.name, price, qty });
  }

  const shipRows = shipRes.ok ? await shipRes.json() : [];
  const shipping = Number((shipRows[0] && shipRows[0].number_value) || 0);

  const total = subtotal + shipping;
  const amount = toCents(total);
  if (amount < 50) return json({ error: "Order total is below the minimum for card payment." }, 400);

  // Create the pending order first so we can tie the PaymentIntent to it.
  const order = {
    id: crypto.randomUUID(),
    user_id: body.user_id || null,
    customer_name: body.customer_name,
    customer_email: body.customer_email,
    customer_phone: body.customer_phone || null,
    shipping_address: body.shipping_address,
    items: lineItems,
    subtotal,
    shipping,
    total,
    status: "pending",
    paid: false,
  };

  const orderRes = await fetch(`${env.SUPABASE_URL}/rest/v1/orders`, {
    method: "POST",
    headers: { ...supabaseHeaders(env), Prefer: "return=representation" },
    body: JSON.stringify(order),
  });
  if (!orderRes.ok) {
    return json({ error: "Could not create the order." }, 500);
  }
  const created = (await orderRes.json())[0] || order;

  // Create the PaymentIntent, tagged with the order id for the webhook.
  let intent;
  try {
    intent = await stripeRequest(env, "payment_intents", {
      amount,
      currency: "usd",
      "automatic_payment_methods": { enabled: true },
      description: `L'Étoile du Liban order ${created.id}`,
      receipt_email: body.customer_email,
      metadata: { order_id: created.id },
    });
  } catch (e) {
    return json({ error: "Could not start the payment. " + e.message }, 502);
  }

  // Record the PaymentIntent id on the order.
  await fetch(`${env.SUPABASE_URL}/rest/v1/orders?id=eq.${created.id}`, {
    method: "PATCH",
    headers: supabaseHeaders(env),
    body: JSON.stringify({ payment_intent_id: intent.id }),
  });

  return json({
    clientSecret: intent.client_secret,
    orderId: created.id,
    amount,
    total,
  });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}
