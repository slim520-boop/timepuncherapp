const json = (obj, status) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const EMAIL_RE = new RegExp('^[^\\s@<>"\',;()]+@[^\\s@.]+(\\.[^\\s@.]+)*\\.[a-z]{2,}$');
const MIME = {
  html: 'text/html; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
};
function fixType(res, assetPath) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct && !ct.startsWith('application/octet-stream')) return res;
  const m = /\.([A-Za-z0-9]+)$/.exec(assetPath);
  const want = m ? MIME[m[1].toLowerCase()] : null;
  if (!want) return res;
  const headers = new Headers(res.headers);
  headers.set('content-type', want);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
async function subscribe(req, env) {
  const type = (req.headers.get('content-type') || '').toLowerCase();
  let data = {};
  try {
    if (type.includes('application/json')) {
      const j = await req.json();
      if (j && typeof j === 'object') data = j;
    } else {
      data = Object.fromEntries((await req.formData()).entries());
    }
  } catch (e) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  // Honeypot: bots that fill the hidden field get a fake success and nothing is stored.
  const hp = data['bot-field'];
  if (typeof hp === 'string' ? hp.trim() !== '' : hp != null && hp !== '') return json({ ok: true }, 200);
  const raw = typeof data.email === 'string' ? data.email : '';
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 200 || raw.length > 1000 || !EMAIL_RE.test(email)) return json({ ok: false, error: 'invalid_email' }, 400);
  const key = 'email:' + email;
  try {
    const existing = await env.NEWSLETTER.get(key);
    if (existing !== null) return json({ ok: true }, 200);
    await env.NEWSLETTER.put(key, JSON.stringify({ email, subscribed_at: new Date().toISOString(), source: 'newsletter-form' }));
  } catch (e) {
    return json({ ok: false, error: 'storage_error' }, 500);
  }
  return json({ ok: true }, 200);
}
// ---------------------------------------------------------------------------
// TimePuncher v1.4.19 billing (Stripe subscriptions for Team Pro / Team Unlimited)
// Secrets (Worker secrets, never in site files): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
// SUPABASE_SERVICE_ROLE_KEY, optional SUPABASE_URL.
// STRIPE_PRO_499 and STRIPE_AI_999 are plain variables holding the Stripe price ids for Team Pro ($4.99) and Team Unlimited ($9.99).
// ---------------------------------------------------------------------------
const SITE = 'https://time-puncher.com';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_SUB_STATUSES = ['active', 'trialing', 'past_due'];

function sbUrl(env) { return String(env.SUPABASE_URL || 'https://tycxtjvdlsrtqtqzthyh.supabase.co').replace(/\/+$/, ''); }
function sbHeaders(env) {
  const k = env.SUPABASE_SERVICE_ROLE_KEY;
  const h = { apikey: k, 'content-type': 'application/json' };
  // Legacy JWT service_role keys are also sent as Bearer; new sb_secret_ keys go only in apikey.
  if (!String(k).startsWith('sb_')) h.authorization = 'Bearer ' + k;
  return h;
}
function billingConfigured(env) { return !!(env.STRIPE_SECRET_KEY && env.SUPABASE_SERVICE_ROLE_KEY); }

async function readJson(req) {
  try { const j = await req.json(); return j && typeof j === 'object' ? j : null; } catch (e) { return null; }
}

// Validates the caller's Supabase access token and confirms they own team_id.
async function authOwner(req, env, teamId) {
  const auth = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m) return { error: json({ error: 'Please sign in again.' }, 401) };
  if (!teamId || !UUID_RE.test(String(teamId))) return { error: json({ error: 'Invalid team.' }, 400) };
  const token = m[1];
  let user;
  try {
    const ur = await fetch(sbUrl(env) + '/auth/v1/user', { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + token } });
    if (!ur.ok) return { error: json({ error: 'Please sign in again.' }, 401) };
    user = await ur.json();
  } catch (e) {
    return { error: json({ error: 'Could not verify your sign-in. Try again.' }, 502) };
  }
  if (!user || !user.id) return { error: json({ error: 'Please sign in again.' }, 401) };
  let team;
  try {
    const sel = 'id,owner_id,name,plan,stripe_customer_id,stripe_subscription_id,subscription_status';
    const tr = await fetch(sbUrl(env) + '/rest/v1/teams?id=eq.' + encodeURIComponent(teamId) + '&select=' + sel, { headers: sbHeaders(env) });
    if (!tr.ok) return { error: json({ error: 'Could not load your team. Try again.' }, 502) };
    const rows = await tr.json();
    team = Array.isArray(rows) ? rows[0] : null;
  } catch (e) {
    return { error: json({ error: 'Could not load your team. Try again.' }, 502) };
  }
  if (!team) return { error: json({ error: 'Team not found.' }, 404) };
  if (team.owner_id !== user.id) return { error: json({ error: 'Only the team manager can manage billing.' }, 403) };
  return { user, team };
}

async function stripePost(env, path, params) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) body.append(k, String(v));
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, data };
}
async function stripeGet(env, path) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY } });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, data };
}

async function stripeDelete(env, path) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { method: 'DELETE', headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY } });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, data };
}

async function createPortal(env, customerId) {
  const p = await stripePost(env, 'billing_portal/sessions', { customer: customerId, return_url: SITE + '/team/', configuration: env.STRIPE_PORTAL_CONFIG_ID || undefined });
  if (!p.ok || !p.data || !p.data.url) return json({ error: 'Could not open billing management. Try again later.' }, 502);
  return json({ url: p.data.url }, 200);
}

async function billingCheckout(req, env) {
  if (!billingConfigured(env)) return json({ error: 'Billing is not configured yet.' }, 503);
  const body = await readJson(req);
  if (!body) return json({ error: 'Bad request.' }, 400);
  const tier = body.tier === 'unlimited' ? 'unlimited' : body.tier === 'pro' ? 'pro' : null;
  if (!tier) return json({ error: 'Choose Team Pro or Team Unlimited.' }, 400);
  const a = await authOwner(req, env, body.team_id);
  if (a.error) return a.error;
  const priceId = tier === 'unlimited' ? env.STRIPE_AI_999 : env.STRIPE_PRO_499;
  if (!priceId) return json({ error: 'Billing is not configured yet.' }, 503);
  const team = a.team;
  // Already subscribed: send to the Billing Portal so they can switch plans without a duplicate subscription.
  if (team.stripe_customer_id && ACTIVE_SUB_STATUSES.includes(team.subscription_status)) {
    return createPortal(env, team.stripe_customer_id);
  }
  const params = {
    mode: 'subscription',
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': 1,
    client_reference_id: team.id,
    'metadata[team_id]': team.id,
    'metadata[owner_id]': a.user.id,
    'metadata[tier]': tier,
    'subscription_data[metadata][team_id]': team.id,
    'subscription_data[metadata][owner_id]': a.user.id,
    'subscription_data[metadata][tier]': tier,
    allow_promotion_codes: 'true',
    success_url: SITE + '/team/?billing=success',
    cancel_url: SITE + '/team/?billing=cancel'
  };
  if (team.stripe_customer_id) params.customer = team.stripe_customer_id;
  else if (a.user.email) params.customer_email = a.user.email;
  const s = await stripePost(env, 'checkout/sessions', params);
  if (!s.ok || !s.data || !s.data.url) return json({ error: 'Could not start checkout. Try again later.' }, 502);
  return json({ url: s.data.url }, 200);
}

async function billingPortal(req, env) {
  if (!billingConfigured(env)) return json({ error: 'Billing is not configured yet.' }, 503);
  const body = await readJson(req);
  if (!body) return json({ error: 'Bad request.' }, 400);
  const a = await authOwner(req, env, body.team_id);
  if (a.error) return a.error;
  if (!a.team.stripe_customer_id) return json({ error: 'No billing account yet. Choose a plan to subscribe.' }, 400);
  return createPortal(env, a.team.stripe_customer_id);
}

// --- webhook signature -------------------------------------------------------
function hex(buf) { return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''); }
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function verifyStripeSignature(raw, header, secret, toleranceSec = 300) {
  if (!header || !secret) return false;
  let t = null; const v1 = [];
  for (const part of String(header).split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v; else if (k === 'v1') v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || !v1.length) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(t)) > toleranceSec) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + raw)));
  return v1.some(sig => safeEqual(sig.toLowerCase(), mac));
}

// --- webhook data sync -------------------------------------------------------
async function sbFindTeam(env, filter) {
  const r = await fetch(sbUrl(env) + '/rest/v1/teams?' + filter + '&select=id,plan,max_employees,stripe_customer_id,stripe_subscription_id,subscription_status&limit=1', { headers: sbHeaders(env) });
  if (!r.ok) throw new Error('supabase_select_' + r.status);
  const rows = await r.json();
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}
async function resolveTeam(env, ids) {
  if (ids.teamId && UUID_RE.test(ids.teamId)) { const t = await sbFindTeam(env, 'id=eq.' + encodeURIComponent(ids.teamId)); if (t) return t; }
  if (ids.subscriptionId) { const t = await sbFindTeam(env, 'stripe_subscription_id=eq.' + encodeURIComponent(ids.subscriptionId)); if (t) return t; }
  if (ids.customerId) { const t = await sbFindTeam(env, 'stripe_customer_id=eq.' + encodeURIComponent(ids.customerId)); if (t) return t; }
  return null;
}
async function sbPatchTeam(env, teamId, patch) {
  const h = Object.assign({}, sbHeaders(env), { prefer: 'return=minimal' });
  const r = await fetch(sbUrl(env) + '/rest/v1/teams?id=eq.' + encodeURIComponent(teamId), { method: 'PATCH', headers: h, body: JSON.stringify(patch) });
  if (!r.ok) throw new Error('supabase_patch_' + r.status);
}
function idOf(x) { return !x ? null : typeof x === 'string' ? x : x.id || null; }
function subPriceId(sub) {
  const item = sub && sub.items && Array.isArray(sub.items.data) ? sub.items.data[0] : null;
  return item && item.price ? idOf(item.price) : null;
}
function subPeriodEnd(sub) {
  if (!sub) return null;
  let ts = sub.current_period_end;
  if (!ts && sub.items && Array.isArray(sub.items.data) && sub.items.data[0]) ts = sub.items.data[0].current_period_end;
  return ts ? new Date(ts * 1000).toISOString() : null;
}
function tierForPrice(env, priceId, fallbackTier) {
  if (priceId && env.STRIPE_AI_999 && priceId === env.STRIPE_AI_999) return 'unlimited';
  if (priceId && env.STRIPE_PRO_499 && priceId === env.STRIPE_PRO_499) return 'pro';
  return fallbackTier === 'unlimited' ? 'unlimited' : 'pro';
}
function invoiceSubscriptionId(inv) {
  if (!inv) return null;
  if (inv.subscription) return idOf(inv.subscription);
  const d = inv.parent && inv.parent.subscription_details;
  return d ? idOf(d.subscription) : null;
}

// Applies a subscription object to the team row.
async function applySubscription(env, sub, team, deleted) {
  const status = deleted ? 'canceled' : String(sub.status || '');
  const patch = {
    subscription_status: status || null,
    stripe_subscription_id: sub.id || team.stripe_subscription_id || null,
    stripe_customer_id: idOf(sub.customer) || team.stripe_customer_id || null
  };
  const cpe = subPeriodEnd(sub);
  if (cpe) patch.current_period_end = cpe;
  if (!deleted && (status === 'active' || status === 'trialing')) {
    const tier = tierForPrice(env, subPriceId(sub), sub.metadata && sub.metadata.tier);
    patch.plan = tier;
    patch.max_employees = tier === 'unlimited' ? null : 25;
  } else if (!deleted && status === 'past_due') {
    // Keep the current paid plan while Stripe retries the payment.
  } else if (deleted || status === 'canceled' || status === 'unpaid' || status === 'incomplete_expired') {
    patch.plan = 'free';
    patch.max_employees = 5;
  }
  // 'incomplete' / 'paused': record status only.
  await sbPatchTeam(env, team.id, patch);
}

async function billingWebhook(req, env) {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'Billing is not configured yet.' }, 503);
  const raw = await req.text();
  const ok = await verifyStripeSignature(raw, req.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return json({ error: 'Invalid signature.' }, 400);
  let event;
  try { event = JSON.parse(raw); } catch (e) { return json({ error: 'Invalid payload.' }, 400); }
  const type = event && event.type;
  const obj = event && event.data && event.data.object;
  if (!obj) return json({ received: true }, 200);
  try {
    if (type === 'checkout.session.completed') {
      if (obj.mode && obj.mode !== 'subscription') return json({ received: true }, 200);
      const subId = idOf(obj.subscription);
      const team = await resolveTeam(env, { teamId: (obj.metadata && obj.metadata.team_id) || obj.client_reference_id, subscriptionId: subId, customerId: idOf(obj.customer) });
      if (!team) {
        // The team was deleted while checkout was open: do not leave a subscription nobody can manage.
        if (subId && env.STRIPE_SECRET_KEY && obj.metadata && UUID_RE.test(String(obj.metadata.team_id || ''))) await cancelSubscription(env, subId);
        return json({ received: true }, 200);
      }
      if (subId && env.STRIPE_SECRET_KEY) {
        const s = await stripeGet(env, 'subscriptions/' + encodeURIComponent(subId));
        if (!s.ok || !s.data) return json({ error: 'stripe_fetch_failed' }, 502);
        if (!s.data.metadata || !s.data.metadata.tier) s.data.metadata = Object.assign({}, s.data.metadata, { tier: obj.metadata && obj.metadata.tier });
        await applySubscription(env, s.data, team, false);
      } else {
        await sbPatchTeam(env, team.id, { stripe_customer_id: idOf(obj.customer) || team.stripe_customer_id, stripe_subscription_id: subId || team.stripe_subscription_id });
      }
    } else if (type === 'customer.subscription.created' || type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
      const team = await resolveTeam(env, { teamId: obj.metadata && obj.metadata.team_id, subscriptionId: obj.id, customerId: idOf(obj.customer) });
      if (!team) return json({ received: true }, 200);
      // Ignore stale events for an older subscription once a newer one is linked.
      if (team.stripe_subscription_id && team.stripe_subscription_id !== obj.id && type !== 'customer.subscription.created' && ACTIVE_SUB_STATUSES.includes(team.subscription_status)) {
        return json({ received: true }, 200);
      }
      await applySubscription(env, obj, team, type === 'customer.subscription.deleted');
    } else if (type === 'invoice.payment_failed') {
      const subId = invoiceSubscriptionId(obj);
      const team = await resolveTeam(env, { subscriptionId: subId, customerId: idOf(obj.customer) });
      if (!team) return json({ received: true }, 200);
      await sbPatchTeam(env, team.id, { subscription_status: 'past_due' });
    }
  } catch (e) {
    return json({ error: 'sync_failed' }, 500); // non-2xx so Stripe retries
  }
  return json({ received: true }, 200);
}

// ---------------------------------------------------------------------------
// Account deletion (v1.4.22): cancel the Stripe subscription of every team the caller owns, then
// delete the account. If a cancellation cannot be confirmed, nothing is deleted.
// Backed up in the database by the teams_block_delete_with_subscription trigger.
// ---------------------------------------------------------------------------
const ENDED_SUB_STATUSES = ['canceled', 'incomplete_expired'];
// Public browser key (same one as auth.js). Used with the caller's own token, so row level security applies.
function sbPublicKey(env) { return env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_C6tJ-V-FWeuD9G31GjVbKQ_cz_bxjCg'; }

function stripeMissing(r) {
  const e = r && r.data && r.data.error;
  // "a similar object exists in live/test mode" means the wrong key is set, not that the object is gone.
  return !!e && e.code === 'resource_missing' && !/similar object exists/i.test(e.message || '');
}
// Resolves only once Stripe confirms the subscription has ended (or never existed). Throws otherwise.
async function cancelSubscription(env, subId) {
  const path = 'subscriptions/' + encodeURIComponent(subId);
  const d = await stripeDelete(env, path);
  if (d.ok && d.data && ENDED_SUB_STATUSES.includes(d.data.status)) return;
  // Stripe answers "missing" when canceling an already canceled subscription, so check its real state.
  const g = await stripeGet(env, path);
  if (stripeMissing(g) || (g.ok && g.data && ENDED_SUB_STATUSES.includes(g.data.status))) return;
  throw new Error('stripe_cancel_' + d.status);
}
async function cancelTeamSubscriptions(env, team) {
  const ids = new Set();
  if (team.stripe_subscription_id) ids.add(team.stripe_subscription_id);
  if (team.stripe_customer_id) {
    // Also catch a subscription for this team that the webhook never linked.
    const l = await stripeGet(env, 'subscriptions?limit=100&customer=' + encodeURIComponent(team.stripe_customer_id));
    if (l.ok && l.data && Array.isArray(l.data.data)) {
      for (const s of l.data.data) if (s.metadata && s.metadata.team_id === team.id) ids.add(s.id);
    } else if (!stripeMissing(l)) throw new Error('stripe_list_' + l.status);
  }
  for (const id of ids) await cancelSubscription(env, id);
}

async function accountDelete(req, env) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return json({ error: 'Please sign in again.' }, 401);
  const asUser = { apikey: sbPublicKey(env), authorization: 'Bearer ' + m[1], 'content-type': 'application/json' };
  let teams;
  try {
    const ur = await fetch(sbUrl(env) + '/auth/v1/user', { headers: asUser });
    if (ur.status === 401 || ur.status === 403) return json({ error: 'Please sign in again.' }, 401);
    const user = ur.ok ? await ur.json() : null;
    if (!user || !user.id) throw new Error('auth_' + ur.status);
    const tr = await fetch(sbUrl(env) + '/rest/v1/teams?owner_id=eq.' + encodeURIComponent(user.id) + '&select=id,stripe_customer_id,stripe_subscription_id,subscription_status', { headers: asUser });
    teams = tr.ok ? await tr.json() : null;
    if (!Array.isArray(teams)) throw new Error('teams_' + tr.status);
  } catch (e) {
    return json({ error: 'Could not check your account. Nothing was deleted. Try again.' }, 502);
  }
  const billed = teams.filter(t => t.stripe_subscription_id || t.stripe_customer_id);
  const keep = 'We could not cancel your paid plan, so your account was not deleted. Try again, or cancel it from Manage billing in your team dashboard first.';
  if (billed.length && !billingConfigured(env)) return json({ error: keep }, 503);
  try {
    for (const team of billed) {
      await cancelTeamSubscriptions(env, team);
      await sbPatchTeam(env, team.id, { plan: 'free', max_employees: 5, subscription_status: 'canceled' });
    }
  } catch (e) {
    return json({ error: keep }, 502);
  }
  let deleted = false;
  try {
    deleted = (await fetch(sbUrl(env) + '/rest/v1/rpc/delete_my_account', { method: 'POST', headers: asUser, body: '{}' })).ok;
  } catch (e) {}
  if (!deleted) return json({ error: (billed.length ? 'Your paid plan is canceled, but your' : 'Your') + ' account could not be deleted. Try again.' }, 502);
  return json({ ok: true }, 200);
}

// ---------------------------------------------------------------------------
// Shared calculator links (v1.4.24) carry the entered values, e.g. /tools/overtime-pay/?h=46&r=20.
// Take them out of the address before the analytics tag loads; share.js reads them from window.__tpq.
// Campaign parameters such as utm_source are kept.
// ---------------------------------------------------------------------------
const TOOL_PAGE_RE = /^\/tools\/[^/]+\/(index\.html)?$/;
const TAG_OPEN = '<script>(function(w,d,s,l,i)';
const HIDE_VALUES = "<script>(function(){var q=new URLSearchParams(location.search),k=new URLSearchParams(),n=0;q.forEach(function(v,p){if(/^(utm_|gclid|gbraid|wbraid|dclid|fbclid|msclkid|srsltid|_gl)/.test(p))k.append(p,v);else n++});if(!n)return;window.__tpq=location.search;k=k.toString();history.replaceState(history.state,'',location.pathname+(k?'?'+k:'')+location.hash)})()</script>";
async function sharedLinkPage(env, url) {
  // Fetched without the visitor's cache headers, so an older cached copy is never reused.
  const r = await env.ASSETS.fetch(new Request(new URL(url.pathname.replace(/(index\.html)?$/, 'index.html'), url)));
  if (r.status !== 200) return null;
  const html = await r.text();
  const i = html.indexOf(TAG_OPEN);
  if (i < 0) return null;
  const headers = new Headers(r.headers);
  for (const h of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(h);
  headers.set('content-type', MIME.html);
  // The version on share.js skips copies cached by an older service worker, which cannot read __tpq.
  return new Response((html.slice(0, i) + HIDE_VALUES + html.slice(i)).replace('share.js"', 'share.js?v=1.4.24"'), { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Shift screenshots (v1.5.0): runs on a cron trigger. Expires images after 90 days, then erases every
// removed file through the Storage API. Access to a removed image ends at once; this only frees the file.
// ---------------------------------------------------------------------------
async function cleanShiftImages(env) {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return { skipped: true };
  const h = sbHeaders(env), base = sbUrl(env);
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: h, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error('shift_images ' + method + ' ' + path.split('?')[0] + ' ' + r.status);
    return r;
  };
  await call('DELETE', '/rest/v1/team_shift_attachments?expires_at=lt.' + encodeURIComponent(new Date().toISOString()));
  let erased = 0;
  // 15 batches of 50 stays under the 50-subrequest limit of the Workers Free plan.
  for (let i = 0; i < 15; i++) {
    const rows = await (await call('GET', '/rest/v1/team_shift_image_deletions?select=path&order=queued_at&limit=50')).json();
    if (!rows.length) break;
    const paths = rows.map(r => r.path);
    await call('DELETE', '/storage/v1/object/shift-proof', { prefixes: paths });
    await call('DELETE', '/rest/v1/team_shift_image_deletions?path=in.(' + encodeURIComponent(paths.map(p => '"' + p + '"').join(',')) + ')');
    erased += paths.length;
  }
  return { erased };
}

const NF = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found | TimePuncher</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/style.css"></head><body><main class="shell" style="padding:64px 0"><h1>Page not found</h1><p><a href="/">Back to TimePuncher</a></p></main></body></html>';
const REDIRECTS = { '/privacy': '/privacy.html', '/privacy/': '/privacy.html', '/terms': '/terms.html', '/terms/': '/terms.html' };
export default {
  async scheduled(event, env) {
    await cleanShiftImages(env);
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.hostname === 'www.time-puncher.com') {
      return Response.redirect('https://time-puncher.com' + url.pathname + url.search, 301);
    }
    if (url.pathname === '/api/subscribe') {
      if (req.method !== 'POST') return new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), { status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' } });
      return subscribe(req, env);
    }
    if (url.pathname === '/api/billing/checkout' || url.pathname === '/api/billing/portal' || url.pathname === '/api/billing/webhook') {
      if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed.' }), { status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' } });
      if (url.pathname === '/api/billing/webhook') return billingWebhook(req, env);
      if (url.pathname === '/api/billing/portal') return billingPortal(req, env);
      return billingCheckout(req, env);
    }
    if (url.pathname === '/api/account/delete') {
      if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed.' }), { status: 405, headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' } });
      return accountDelete(req, env);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const p = url.pathname;
    if (REDIRECTS[p]) return Response.redirect(new URL(REDIRECTS[p] + url.search, url).toString(), 301);
    if (url.search && req.method === 'GET' && TOOL_PAGE_RE.test(p)) {
      const r = await sharedLinkPage(env, url);
      if (r) return r;
    }
    if (p.endsWith('/')) {
      const assetPath = p + 'index.html';
      const r = await env.ASSETS.fetch(new Request(new URL(assetPath + url.search, url), req));
      if (r.status !== 404) return fixType(r, assetPath);
    } else {
      const r = await env.ASSETS.fetch(req);
      if (r.status !== 404) return fixType(r, p);
      if (!/\.[A-Za-z0-9]+$/.test(p)) {
        const h = await env.ASSETS.fetch(new Request(new URL(p + '/index.html', url), { method: 'HEAD' }));
        if (h.status !== 404) return Response.redirect(new URL(p + '/' + url.search, url).toString(), 301);
      }
    }
    return new Response(req.method === 'HEAD' ? null : NF, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }
};
