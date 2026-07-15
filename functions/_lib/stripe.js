// Dependency-free Stripe helpers for Cloudflare Pages Functions.
// We talk to Stripe's REST API with fetch (no node SDK) to avoid the
// node:net/tls bundler failures the nodemailer migration hit, and to match
// the existing Supabase-over-fetch pattern in this project.
//
// The SECRET key (STRIPE_SECRET_KEY) is read from the environment on the
// server only. It is never sent to the browser, written to config.js, or
// logged.

const STRIPE_API = "https://api.stripe.com/v1";

// Flatten a nested object into Stripe's bracket form-encoding, e.g.
// { metadata: { order_id: "x" } } -> "metadata[order_id]=x"
function encodeForm(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    const field = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === "object" && !Array.isArray(value)) {
      encodeForm(value, field, out);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => {
        if (typeof v === "object") encodeForm(v, `${field}[${i}]`, out);
        else out.append(`${field}[${i}]`, String(v));
      });
    } else {
      out.append(field, String(value));
    }
  }
  return out;
}

export async function stripeRequest(env, path, params, method = "POST") {
  const secret = env.STRIPE_SECRET_KEY;
  if (!secret) throw new Error("STRIPE_SECRET_KEY is not configured.");

  const init = {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      "content-type": "application/x-www-form-urlencoded",
    },
  };
  if (params) init.body = encodeForm(params).toString();

  const res = await fetch(`${STRIPE_API}/${path}`, init);
  const data = await res.json();
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || "Stripe request failed.";
    const err = new Error(msg);
    err.stripe = data && data.error;
    throw err;
  }
  return data;
}

// Dollars (number) -> integer cents, guarding float drift.
export function toCents(dollars) {
  return Math.round(Number(dollars) * 100);
}

// Verify a Stripe webhook signature using Web Crypto (no node SDK).
// Mirrors Stripe's scheme: sign `${timestamp}.${payload}` with HMAC-SHA256,
// compare against the v1 signature, and reject events outside the tolerance.
export async function verifyStripeSignature(rawBody, sigHeader, secret, toleranceSec = 300) {
  if (!sigHeader || !secret) return false;

  let timestamp = null;
  const signatures = [];
  for (const part of sigHeader.split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") timestamp = v;
    else if (k === "v1") signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");

  // Timestamp tolerance (uses request-time Date; fine for replay protection).
  const ts = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > toleranceSec) return false;

  // Constant-time compare against any provided v1 signature.
  return signatures.some((sig) => timingSafeEqual(sig, expected));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
