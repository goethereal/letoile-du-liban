import { supabaseHeaders } from "../_lib/supabase.js";
import { verifyStripeSignature } from "../_lib/stripe.js";
import { sendOrderConfirmationEmail } from "../_lib/email.js";

// Stripe -> us. Fires when a payment settles. We verify the signature, mark
// the matching order paid, and send the confirmation email. This is the
// authoritative source of "the order is paid" — never the browser.
export async function onRequestPost({ request, env }) {
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");

  const ok = await verifyStripeSignature(rawBody, signature, env.STRIPE_WEBHOOK_SECRET);
  if (!ok) {
    return new Response(JSON.stringify({ error: "Invalid signature." }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response("Bad payload", { status: 400 });
  }

  try {
    if (event.type === "payment_intent.succeeded") {
      await markOrderPaid(env, event.data.object);
    } else if (event.type === "payment_intent.payment_failed") {
      await markOrderFailed(env, event.data.object);
    }
  } catch (e) {
    console.error("Webhook handling error:", e);
    // 500 so Stripe retries.
    return new Response("Handler error", { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

async function markOrderPaid(env, intent) {
  const orderId = intent.metadata && intent.metadata.order_id;
  if (!orderId) return;

  // Idempotent: only act on the transition from unpaid -> paid so retries
  // and duplicate events don't re-send email.
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}&paid=eq.false`,
    {
      method: "PATCH",
      headers: { ...supabaseHeaders(env), Prefer: "return=representation" },
      body: JSON.stringify({ paid: true, status: "confirmed", payment_intent_id: intent.id }),
    }
  );
  const updated = res.ok ? await res.json() : [];
  if (updated.length > 0) {
    try {
      await sendOrderConfirmationEmail(env, updated[0]);
    } catch (e) {
      console.error("Confirmation email failed:", e);
    }
  }
}

async function markOrderFailed(env, intent) {
  const orderId = intent.metadata && intent.metadata.order_id;
  if (!orderId) return;
  await fetch(`${env.SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}&paid=eq.false`, {
    method: "PATCH",
    headers: supabaseHeaders(env),
    body: JSON.stringify({ status: "pending" }),
  });
}
