// ShiftStack sandbox-only webhook and private invoice ledger gateway.
// Supabase Edge Function, public entrypoint but never trusts an unsigned payment
// or an unauthenticated ledger operation. No production payments.
const SERVICE = "shiftstack-sandbox-payments";
const MAX_BYTES = 128 * 1024;
const ALLOWED_EVENTS = new Set([
  "invoice.finalized", "invoice.paid", "invoice.payment_failed",
  "invoice.voided", "invoice.marked_uncollectible"
]);

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
function failure(status, error) { return reply({ error }, status); }
function serviceKey() {
  // Legacy service role key remains available in the managed Edge runtime.
  // Never send this value to a browser, log it, or store it in source.
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}
function baseUrl() { return Deno.env.get("SUPABASE_URL") || ""; }
async function privileged(path, init = {}) {
  const key = serviceKey();
  const url = baseUrl();
  if (!key || !url) throw new Error("Supabase service credentials unavailable");
  const headers = {
    apikey: key,
    Authorization: "Bearer " + key,
    "Content-Type": "application/json",
    ...(init.headers || {})
  };
  const response = await fetch(url + path, { ...init, headers });
  const parsed = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error("Database or Auth service request failed");
    error.httpStatus = response.status;
    throw error;
  }
  return parsed;
}
async function runtime() {
  const rows = await privileged("/rest/v1/shiftstack_payment_runtime?id=eq.1&select=ledger_token_sha256");
  return Array.isArray(rows) ? rows[0] : null;
}
function hex(bytes) { return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join(""); }
async function sha256(value) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
function equalConstant(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
async function authorized(req, conf) {
  const auth = req.headers.get("authorization") || "";
  if (!conf?.ledger_token_sha256 || !auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7);
  if (token.length !== 64 || !/^[a-f0-9]{64}$/i.test(token)) return false;
  return equalConstant(await sha256(token), conf.ledger_token_sha256);
}
async function bodyJson(req, max = 8192) {
  const raw = await req.arrayBuffer();
  if (raw.byteLength === 0 || raw.byteLength > max) throw new Error("Bad JSON request size");
  return JSON.parse(new TextDecoder().decode(raw));
}
function validUUID(value) { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function safeQuote(value) { return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value); }
function cents(value) { return Number.isSafeInteger(value) && value >= 0 && value <= 999999; }
function account(value) { return typeof value === "string" && /^acct_[A-Za-z0-9]{8,}$/.test(value); }

async function reserve(payload) {
  // Payment issuance is unavailable until Stripe's signing secret is installed.
  // Never create an invoice whose events cannot be authenticated and recorded.
  const signingSecret = Deno.env.get("STRIPE_CONNECT_WEBHOOK_SECRET");
  if (payload?.chargeModel !== "direct" || !/^(sk|rk)_test_/.test(Deno.env.get("SHIFTSTACK_STRIPE_TEST_KEY") || "")
      || !/^whsec_[a-zA-Z0-9]+$/.test(signingSecret || "") || signingSecret === Deno.env.get("STRIPE_WEBHOOK_SECRET")) {
    return failure(503, "Configure the Stripe sandbox webhook signing secret first");
  }
  const { postId, ownerId, quoteId, contractorAccountId, customerEmail, laborCents, materialsCents, amountCents, platformFeeCents } = payload || {};
  if (!validUUID(postId) || !validUUID(ownerId) || !safeQuote(quoteId) || !account(contractorAccountId)
      || typeof customerEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail) || customerEmail.length > 254
      || !cents(laborCents) || laborCents < 1000 || !cents(materialsCents)
      || !cents(amountCents) || !cents(platformFeeCents)
      || laborCents + materialsCents !== amountCents
      || Math.floor((laborCents * 1000 + 5000) / 10000) !== platformFeeCents) {
    return failure(400, "Invalid invoice quote or amount");
  }
  const jobs = await privileged("/rest/v1/work_posts?id=eq." + encodeURIComponent(postId) + "&select=id,owner_id,assigned_worker_id,status&limit=1");
  const job = Array.isArray(jobs) ? jobs[0] : null;
  if (!job || job.owner_id !== ownerId || job.status !== "assigned" || !validUUID(job.assigned_worker_id)) {
    return failure(403, "Only the assigned job owner can issue a sandbox invoice");
  }
  // These values came from the server's fresh v2 account read, not the quote form.
  if (payload.workerId !== job.assigned_worker_id || !validUUID(payload.onboardingNonce))
    return failure(409, "Contractor identity does not match the assigned worker");
  const bindings = await privileged("/rest/v1/shiftstack_sandbox_connect_sessions?worker_id=eq." +
    job.assigned_worker_id + "&stripe_account_id=eq." + contractorAccountId +
    "&nonce=eq." + payload.onboardingNonce + "&select=worker_id&limit=1");
  if (!Array.isArray(bindings) || bindings.length !== 1 || bindings[0].worker_id !== job.assigned_worker_id)
    return failure(409, "Contractor onboarding could not be verified");
  const apps = await privileged("/rest/v1/work_applications?post_id=eq." + encodeURIComponent(postId) +
      "&worker_id=eq." + encodeURIComponent(job.assigned_worker_id) + "&status=eq.accepted&select=id&limit=1");
  if (!Array.isArray(apps) || !apps.length) return failure(409, "Accepted application not found");

  // In this operator-only sandbox, the billing recipient must match the
  // authenticated job owner's account, never an arbitrary supplied email.
  const owner = await privileged("/auth/v1/admin/users/" + encodeURIComponent(job.owner_id));
  if (!owner?.email || owner.email.trim().toLowerCase() !== customerEmail.trim().toLowerCase()) {
    return failure(409, "The billing email must match the job owner");
  }
  const approvals = await privileged("/rest/v1/shiftstack_sandbox_approved_quotes?quote_id=eq." + encodeURIComponent(quoteId) + "&post_id=eq." + encodeURIComponent(postId) + "&active=eq.true&select=service_description");
  if (!Array.isArray(approvals) || approvals.length !== 1 || typeof payload.serviceDescription !== "string" || approvals[0].service_description !== payload.serviceDescription)
    return failure(409,"Invoice description must match the exact approved quote");
  const row = {
    charge_model: "direct", quote_id: quoteId,
    post_id: job.id,
    assigned_worker_id: job.assigned_worker_id,
    contractor_account_id: contractorAccountId,
    customer_email_hash: await sha256(customerEmail.trim().toLowerCase()),
    currency: "usd",
    labor_cents: laborCents, materials_cents: materialsCents,
    amount_cents: amountCents, platform_fee_cents: platformFeeCents,
    status: "creating"
  };
  try {
    await privileged("/rest/v1/shiftstack_sandbox_invoices", {
      method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row)
    });
  } catch (err) {
    if (err.httpStatus === 409) return failure(409, "Quote or job already reserved. Check the payment ledger before retrying.");
    throw err;
  }
  return reply({ reserved: true, chargeModel: "direct", quoteId, postId: job.id });
}

async function adjustmentReview(row) {
  if (row.status === "review_required") return true;
  const events = await privileged("/rest/v1/shiftstack_sandbox_payment_adjustment_events?quote_id=eq." +
    encodeURIComponent(row.quote_id) + "&select=event_id&limit=1");
  if (!Array.isArray(events)) throw new Error("Adjustment lookup unavailable");
  return events.length > 0;
}

async function hasPaymentReceipt(row) {
  if (row.status !== "paid" || row.charge_model !== "direct") return false;
  const receipts = await privileged("/rest/v1/shiftstack_sandbox_event_bindings?quote_id=eq." +
    encodeURIComponent(row.quote_id) + "&event_type=eq.invoice.paid&select=event_id&limit=1");
  // A binding and its receipt are committed by one database transaction.
  return Array.isArray(receipts) && receipts.length === 1;
}

async function lookupAssignedJob(payload) {
  const { postId, ownerId } = payload || {};
  if (!validUUID(postId) || !validUUID(ownerId)) return failure(400, "Invalid job identifier");
  const posts = await privileged("/rest/v1/work_posts?id=eq." +
    encodeURIComponent(postId) + "&owner_id=eq." + encodeURIComponent(ownerId) + "&select=id,status&limit=1");
  if (!Array.isArray(posts) || posts.length !== 1) {
    return failure(403, "Only the original job owner can access this invoice");
  }
  const rows = await privileged("/rest/v1/shiftstack_sandbox_invoices?post_id=eq." +
    encodeURIComponent(postId) +
    "&select=charge_model,quote_id,post_id,stripe_invoice_id,stripe_payment_intent_id,stripe_customer_id,status,amount_cents,platform_fee_cents,contractor_account_id,customer_email_hash");
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!Array.isArray(rows) || rows.length > 1) return failure(503, "Cannot confirm invoice state");
  if (!row) return reply({status:"not_found"},404);
  return reply({
    paymentRecorded: await hasPaymentReceipt(row),
    reviewRequired: await adjustmentReview(row),
    chargeModel: row.charge_model, quoteId: row.quote_id, postId: row.post_id,
    stripeInvoiceId: row.stripe_invoice_id, stripePaymentIntentId: row.stripe_payment_intent_id,
    stripeCustomerId: row.stripe_customer_id, status: row.status,
    amountCents: row.amount_cents, platformFeeCents: row.platform_fee_cents,
    contractorAccountId: row.contractor_account_id, customerEmailHash: row.customer_email_hash
  });
}

async function finalize(payload) {
  const { chargeModel, quoteId, invoiceId, customerId, paymentIntentId, contractorAccountId,
    platformFeeCents, status, totalCents } = payload || {};
  if (!["direct","destination"].includes(chargeModel) || !safeQuote(quoteId) || !/^in_[A-Za-z0-9]+$/.test(invoiceId || "")
      || !/^cus_[A-Za-z0-9]+$/.test(customerId || "")
      || !/^pi_[A-Za-z0-9]+$/.test(paymentIntentId || "")
      || !account(contractorAccountId) || !cents(platformFeeCents)
      || status !== "open" || !cents(totalCents)) {
    return failure(400, "Invalid verified invoice or PaymentIntent information");
  }
  const rows = await privileged("/rest/v1/shiftstack_sandbox_invoices?quote_id=eq." +
    encodeURIComponent(quoteId) + "&status=eq.creating&charge_model=eq." + chargeModel + "&select=amount_cents,platform_fee_cents,contractor_account_id");
  if (!Array.isArray(rows) || rows.length !== 1
      || rows[0].amount_cents !== totalCents
      || rows[0].platform_fee_cents !== platformFeeCents
      || rows[0].contractor_account_id !== contractorAccountId) {
    return failure(409, "Verified PaymentIntent routing or invoice amount does not match the reserved quote");
  }
  const saved = await privileged("/rest/v1/shiftstack_sandbox_invoices?quote_id=eq." +
    encodeURIComponent(quoteId) + "&status=eq.creating&charge_model=eq." + chargeModel, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        stripe_invoice_id: invoiceId,
        stripe_customer_id: customerId,
        stripe_payment_intent_id: paymentIntentId,
        routing_verified_at: new Date().toISOString(),
        status: "open",
        updated_at: new Date().toISOString()
      })
    });
  if (!Array.isArray(saved) || saved.length !== 1) {
    return failure(409, "Invoice ledger state changed; inspect Stripe before retrying");
  }
  return reply({ recorded: true, quoteId, invoiceId, status: "open" });
}

async function statusQuote(payload) {
  const quoteId = payload?.quoteId;
  if (!safeQuote(quoteId)) return failure(400, "Invalid quote reference");
  const rows = await privileged("/rest/v1/shiftstack_sandbox_invoices?quote_id=eq." +
    encodeURIComponent(quoteId) +
    "&select=quote_id,post_id,stripe_invoice_id,status,amount_cents,platform_fee_cents,last_event_id,updated_at");
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return failure(404, "Quote not found");
  return reply({ reviewRequired: await adjustmentReview(row), quoteId: row.quote_id, postId: row.post_id,
    stripeInvoiceId: row.stripe_invoice_id, status: row.status,
    amountCents: row.amount_cents, platformFeeCents: row.platform_fee_cents,
    lastEventId: row.last_event_id, updatedAt: row.updated_at });
}

async function verifySignature(raw, header, secret) {
  if (!secret?.startsWith("whsec_") || !header) return false;
  const pairs = header.split(",").map(s => s.trim().split("="));
  const t = pairs.find(p => p.length === 2 && p[0] === "t")?.[1];
  if (!t || !/^\d{10}$/.test(t) || Math.abs(Math.floor(Date.now() / 1000) - Number(t)) > 300) return false;
  const expectedSignatures = pairs.filter(p => p.length === 2 && p[0] === "v1" && /^[a-f0-9]{64}$/i.test(p[1])).map(p => p[1]);
  if (!expectedSignatures.length) return false;
  const stamp = new TextEncoder().encode(t + ".");
  const joined = new Uint8Array(stamp.length + raw.length);
  joined.set(stamp);
  joined.set(raw, stamp.length);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = hex(await crypto.subtle.sign("HMAC", key, joined));
  return expectedSignatures.some(sig => equalConstant(sig.toLowerCase(), digest));
}

const ADJUSTMENT_EVENTS = new Set([
  "charge.refunded", "refund.created", "refund.updated", "refund.failed",
  "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed",
  "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"
]);
function parseAdjustment(event) {
  if (event?.livemode !== false || !ADJUSTMENT_EVENTS.has(event.type)
      || !/^evt_[A-Za-z0-9]+$/.test(event.id || "") || !Number.isSafeInteger(event.created) || event.created <= 0) return null;
  const obj = event.data?.object;
  if (!obj || (obj.livemode != null && obj.livemode !== false) || obj.currency !== "usd") return null;
  const charge = event.type === "charge.refunded", refund = event.type.startsWith("refund.");
  const kind = charge ? "charge" : refund ? "refund" : "dispute";
  const prefix = charge ? "ch_" : refund ? "re_" : "dp_";
  const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : obj.payment_intent?.id;
  const amount = charge ? obj.amount_refunded : obj.amount;
  const status = charge ? (obj.refunded === true ? "refunded" : "partially_refunded") : obj.status;
  if (obj.object !== kind || !(new RegExp("^" + prefix + "[A-Za-z0-9]+$")).test(obj.id || "")
      || !/^pi_[A-Za-z0-9]+$/.test(pi || "") || !cents(amount) || amount <= 0
      || typeof status !== "string" || !/^[a-z_]{1,64}$/.test(status)) return null;
  return { event_id: event.id, payment_intent_id: pi, event_type: event.type,
    object_id: obj.id, amount_cents: amount, object_status: status, event_created: event.created };
}
async function adjustmentWebhook(event) {
  // The request has already passed raw-body signature and sandbox checks.
  const entry = parseAdjustment(event);
  if (!entry) return failure(400, "Invalid sandbox payment adjustment");
  const rows = await privileged("/rest/v1/shiftstack_sandbox_invoices?stripe_payment_intent_id=eq." +
    encodeURIComponent(entry.payment_intent_id) + "&select=charge_model,contractor_account_id,quote_id,amount_cents,routing_verified_at&limit=2");
  if (!Array.isArray(rows)) return failure(503, "Adjustment ledger unavailable");
  if (!rows.length) return failure(503, "Payment routing not registered yet");
  if (rows.length !== 1 || !matchesScope(rows[0],event) || !rows[0].routing_verified_at || entry.amount_cents > rows[0].amount_cents)
    return failure(409, "Adjustment does not match a verified ShiftStack invoice");
  return await recordEvent(event, rows[0].quote_id, entry, false);
}

// Delivery count can change when Stripe retries. Compare the signed event data,
// including the account, currency, amount, object identity and creation time.
// Normalize object key order so serialization differences do not change identity.
async function recordEvent(event, quoteId, details, replayOnly) {
  const {pending_webhooks, ...snapshot} = event;
  const canonical = JSON.stringify(snapshot, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value);
  const result = await privileged("/rest/v1/rpc/shiftstack_record_sandbox_event", {
    method:"POST", body:JSON.stringify({
      p_event_id:event.id, p_quote_id:quoteId, p_event_type:event.type,
      p_account:event.account ?? null, p_digest:await sha256(canonical),
      p_created:event.created, p_details:details, p_replay_only:replayOnly
    })
  });
  if (result?.conflict === true) return failure(409, "Receipt mismatch or unbound event");
  const adjustment = ADJUSTMENT_EVENTS.has(event.type);
  if (typeof result?.duplicate !== "boolean" || (replayOnly && !result.duplicate)
      || (adjustment && result.status !== "review_required")
      || !["creating","open","paid","payment_failed","void","uncollectible","review_required"].includes(result.status))
    return failure(503, "Missing receipt");
  return reply({received:true, duplicate:result.duplicate, status:result.status,
    ...(adjustment ? {adjustmentRecorded:true} : {})});
}

function matchesScope(row, event) {
  return row.charge_model === "direct"
    ? account(event.account) && row.contractor_account_id === event.account
    : row.charge_model === "destination" && !event.account;
}

async function verifySettlement(row, inv) {
  const key = Deno.env.get("SHIFTSTACK_STRIPE_TEST_KEY");
  if (!/^(sk|rk)_test_/.test(key || "") || !/^pi_[A-Za-z0-9]+$/.test(row.stripe_payment_intent_id)) return false;
  const headers = {Authorization: "Bearer " + key};
  if (row.charge_model === "direct") headers["Stripe-Account"] = row.contractor_account_id;
  const response = await fetch("https://api.stripe.com/v1/payment_intents/" +
    row.stripe_payment_intent_id + "?expand[]=latest_charge", {headers, redirect:"error",cache:"no-store"});
  if (!response.ok) return false;
  const pi = await response.json(), ch = pi.latest_charge;
  return pi.livemode === false && pi.id === row.stripe_payment_intent_id
    && pi.customer === inv.customer && pi.customer === row.stripe_customer_id
    && pi.status === "succeeded" && pi.currency === "usd"
    && pi.amount === row.amount_cents && pi.amount_received === pi.amount
    && pi.application_fee_amount === row.platform_fee_cents
    && (row.charge_model === "direct" ? pi.transfer_data == null :
      pi.transfer_data?.destination === row.contractor_account_id)
    && ch?.payment_intent === pi.id && ch.livemode === false && ch.paid === true
    && ch.status === "succeeded" && ch.refunded === false && ch.amount_refunded === 0
    && ch.disputed === false && ch.captured === true && ch.amount === pi.amount && ch.currency === "usd"
    && ch.application_fee_amount === row.platform_fee_cents;
}

async function webhook(req, connect) {
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length === 0 || raw.length > MAX_BYTES) return failure(413, "Invalid webhook body size");
  const secret = Deno.env.get(connect ? "STRIPE_CONNECT_WEBHOOK_SECRET" : "STRIPE_WEBHOOK_SECRET");
  if ((connect && secret === Deno.env.get("STRIPE_WEBHOOK_SECRET")) ||
      !await verifySignature(raw, req.headers.get("stripe-signature"), secret)) {
    return failure(400, "Invalid Stripe signature");
  }
  let event;
  try { event = JSON.parse(new TextDecoder().decode(raw)); }
  catch { return failure(400, "Invalid Stripe JSON"); }
  if (event?.livemode !== false || !/^evt_[A-Za-z0-9]+$/.test(event?.id || "")) return failure(400, "Sandbox event required");
  if (connect ? !account(event.account) : event.account != null) return failure(400, "Wrong event scope");
  if (ADJUSTMENT_EVENTS.has(event.type)) return await adjustmentWebhook(event);
  if (!ALLOWED_EVENTS.has(event.type)) return reply({ received: true, ignored: true });
  const inv = event.data?.object || {};
  if (inv.object !== "invoice" || !/^in_[A-Za-z0-9]+$/.test(inv.id || "") || inv.livemode !== false) {
    return failure(400, "Invalid invoice event");
  }
  const metadata = inv.metadata || {};
  if (metadata.shiftstack_payment_type !== "physical_contractor_service" || !safeQuote(metadata.shiftstack_quote_id)) {
    return reply({ received: true, ignored: true });
  }
  const destination = typeof inv.transfer_data?.destination === "string"
    ? inv.transfer_data.destination : inv.transfer_data?.destination?.id;
  const eventTime = event.created;
  // Modern Stripe invoice objects omit the Connect fee and transfer destination.
  // Those were independently verified on the linked PaymentIntent and persisted
  // before the webhook can update the ledger.
  if (!Number.isSafeInteger(eventTime) || eventTime < 1500000000 || !cents(inv.total) || !cents(inv.amount_paid ?? 0)
      || (inv.application_fee_amount != null && !cents(inv.application_fee_amount))
      || (destination != null && !account(destination))) {
    return failure(400, "Invalid invoice monetary fields");
  }
  try {
    const rows = await privileged("/rest/v1/shiftstack_sandbox_invoices?stripe_invoice_id=eq." +
      inv.id + "&select=charge_model,contractor_account_id,stripe_customer_id,stripe_payment_intent_id,post_id,quote_id,amount_cents,platform_fee_cents,routing_verified_at,status");
    if (rows?.length !== 1) return failure(503,"Invoice routing pending");
    const row = rows[0];
    if (!row.routing_verified_at || !matchesScope(row,event) || (connect && inv.transfer_data != null)
        || row.quote_id !== metadata.shiftstack_quote_id
        || row.post_id !== metadata.shiftstack_post_id || row.stripe_customer_id !== inv.customer)
      return failure(409,"Invoice scope mismatch");
    let replayOnly = false;
    if (event.type === "invoice.paid") {
      // Replays after a refund cannot re-verify the original charge. Accept them
      // only if the database atomically confirms the original event fingerprint.
      const receipts = await privileged("/rest/v1/shiftstack_stripe_receipts?event_id=eq." +
        event.id + "&select=event_id&limit=1");
      if (!Array.isArray(receipts)) return failure(503,"Receipt lookup unavailable");
      replayOnly = receipts.length > 0;
      if (!replayOnly && !await verifySettlement(row, inv)) return failure(503,"Settlement unverified");
    }
    return await recordEvent(event, row.quote_id, {
      invoice_id:inv.id, status:inv.status || "", total:inv.total, amount_paid:inv.amount_paid ?? 0,
      fee:inv.application_fee_amount ?? null, destination:destination ?? null,
      currency:inv.currency, paid_out_of_band:inv.paid_out_of_band === true
    }, replayOnly);
  } catch {
    // Non-2xx prompts Stripe retry. An unregistered invoice must never be acknowledged as paid.
    return failure(503, "Invoice event could not be reconciled");
  }
}

Deno.serve(async req => {
  const route = new URL(req.url).pathname.split("/").pop();
  if (req.method === "GET" && route === "health") {
    return reply({ service: SERVICE, livemode: false, status: "running" });
  }
  if (req.method !== "POST") return failure(405, "POST only");
  try {
    const conf = await runtime();
    if (!conf) return failure(503, "Sandbox ledger is not configured");
    if (route === "webhook" || route === "connect-webhook") return await webhook(req, route === "connect-webhook");
    if (!["reserve", "lookup", "finalize", "status", "workflow"].includes(route)) return failure(404, "Route not found");
    if (!await authorized(req, conf)) return failure(401, "Not authorized");
    const payload = await bodyJson(req);
    if (route === "workflow") {
      if (!validUUID(payload?.userId) || !validUUID(payload?.postId) || !["begin","inspect","bind","verify","propose","approve","status"].includes(payload?.action)) return failure(400,"Invalid workflow request");
      if (payload.action === "inspect") {
        const participant = await privileged("/rest/v1/rpc/shiftstack_sandbox_workflow", {
          method:"POST", body:JSON.stringify({p_user:payload.userId,p_post:payload.postId,p_action:"status"})
        });
        if (participant?.role !== "worker") return failure(403, "Assigned contractor required");
        const sessions = await privileged("/rest/v1/shiftstack_sandbox_connect_sessions?worker_id=eq." +
          payload.userId + "&select=nonce,stripe_account_id&limit=1");
        if (!Array.isArray(sessions)) return failure(503, "Cannot check onboarding");
        return reply({nonce:sessions[0]?.nonce,account:sessions[0]?.stripe_account_id});
      }
      const result = await privileged("/rest/v1/rpc/shiftstack_sandbox_workflow", {method:"POST",body:JSON.stringify({p_user:payload.userId,p_post:payload.postId,p_action:payload.action,p_data:payload.data||{}})});
      return result?.error ? failure(409,result.error) : reply(result);
    }
    if (route === "reserve") return await reserve(payload);
    if (route === "lookup") return await lookupAssignedJob(payload);
    if (route === "finalize") return await finalize(payload);
    return await statusQuote(payload);
  } catch {
    // No secrets, request payloads, or customer email addresses in logs.
    return failure(503, "Sandbox invoice service unavailable");
  }
});
