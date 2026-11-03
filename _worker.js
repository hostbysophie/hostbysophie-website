/**
 * Cloudflare Worker — Host By Sophie
 * Handles /create-checkout (Stripe) and serves all static assets.
 *
 * Environment variable (set in Cloudflare dashboard after adding this file):
 *   STRIPE_SECRET_KEY  →  sk_live_xxxxxxxxxxxxxxxxxxxx
 */

const ALLOWED_TYPES = ['booking', 'concierge', 'deposit', 'invoice'];

const PRODUCT_NAMES = {
  booking:   'Vacation Rental Payment — Host By Sophie',
  concierge: 'Concierge Service — Host By Sophie',
  deposit:   'Security Deposit — Host By Sophie',
  invoice:   'Owner Management Fee — Host By Sophie',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ── Owner portal API (server-side auth, per-owner data) ──────────────────
    if (url.pathname.startsWith('/portal-api/')) {
      return portalHandle(request, env, url);
    }

    // ── Proxy for HBS Meeting app: relay summary requests to AssemblyAI ──────
    // (their LLM Gateway blocks direct browser calls; same-origin proxy fixes it)
    if (url.pathname === '/meeting-summary') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }
      try {
        const auth = request.headers.get('authorization') || '';
        const upstream = await fetch('https://llm-gateway.assemblyai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'authorization': auth, 'content-type': 'application/json' },
          body: await request.text(),
        });
        return new Response(await upstream.text(), {
          status: upstream.status,
          headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      } catch (err) {
        return jsonError('Summary proxy error', 502);
      }
    }

    // ── Handle Stripe Checkout session creation ───────────────────────────────
    if (url.pathname === '/create-checkout') {

      // CORS preflight
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }

      try {
        const { amount, email, name, ref, type } = await request.json();

        // Validate
        if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) < 1)
          return jsonError('Invalid amount', 400);
        if (!email || !email.includes('@'))
          return jsonError('Invalid email', 400);
        if (!ALLOWED_TYPES.includes(type))
          return jsonError('Invalid payment type', 400);

        const amountCents = Math.round(parseFloat(amount) * 100);
        const origin = new URL(request.url).origin;

        const params = new URLSearchParams({
          'payment_method_types[]':                          'card',
          'customer_email':                                  email,
          'line_items[0][price_data][currency]':             'usd',
          'line_items[0][price_data][unit_amount]':          amountCents,
          'line_items[0][price_data][product_data][name]':   PRODUCT_NAMES[type],
          ...(ref ? { 'line_items[0][price_data][product_data][description]': ref } : {}),
          'line_items[0][quantity]':                         '1',
          'mode':                                            'payment',
          'success_url':                                     `${origin}/payment-success.html?session_id={CHECKOUT_SESSION_ID}`,
          'cancel_url':                                      `${origin}/payment.html?cancelled=1`,
          'metadata[guest_name]':                            name || '',
          'metadata[reference]':                             ref  || '',
          'metadata[type]':                                  type,
          'payment_intent_data[description]':                `${PRODUCT_NAMES[type]} — ref: ${ref || 'n/a'}`,
          'payment_intent_data[receipt_email]':              email,
        });

        const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: {
            'Authorization':  `Bearer ${env.STRIPE_SECRET_KEY}`,
            'Content-Type':   'application/x-www-form-urlencoded',
            'Stripe-Version': '2024-04-10',
          },
          body: params.toString(),
        });

        const session = await stripeRes.json();

        if (!stripeRes.ok) {
          return jsonError(session?.error?.message || 'Stripe error', 502);
        }

        return new Response(JSON.stringify({ url: session.url }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });

      } catch (err) {
        return jsonError('Server error', 500);
      }
    }

    // ── Sign app: receive a signed pack and email it to Host By Sophie ────────
    // The signing pages (hosted externally) POST the signed pack here.
    // We forward it as a .json attachment via Brevo, sent from the verified
    // hostbysophie@gmail.com sender and delivered to that same inbox.
    //   Environment variable required (Cloudflare → Settings → Variables):
    //     BREVO_API_KEY  →  xkeysib-xxxxxxxx
    if (url.pathname === '/sign-pack') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }
      try {
        const pack = await request.json();
        if (!pack || !pack.signatory || !Array.isArray(pack.signatures)) {
          return jsonError('Invalid pack', 400);
        }

        const sigName  = String(pack.signatory.name  || 'Unknown');
        const sigEmail = String(pack.signatory.email || '');
        const signedCount = pack.signatures.filter(s => s && s.imageDataUrl).length;
        const totalCount  = pack.signatures.length;
        const receivedAt  = new Date().toISOString();

        const packJson = JSON.stringify(pack, null, 2);
        const packB64  = toBase64(packJson);
        const fileSafe = sigName.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();

        const htmlBody =
          '<h2>New signed pack received</h2>' +
          '<p><strong>Signatory:</strong> ' + escapeHtml(sigName) + '</p>' +
          '<p><strong>Email:</strong> ' + escapeHtml(sigEmail || '—') + '</p>' +
          '<p><strong>Zones signed:</strong> ' + signedCount + ' / ' + totalCount + '</p>' +
          '<p><strong>Received:</strong> ' + receivedAt + '</p>' +
          '<p>The signed pack is attached as a <code>.txt</code> file. Open the Sign tool on ' +
          'hostbysophie.com, upload the original PDF, then upload this pack to generate the final signed PDF.</p>';

        const payload = {
          sender:  { name: 'Host By Sophie — Sign', email: 'hostbysophie@gmail.com' },
          to:      [{ email: 'hostbysophie@gmail.com', name: 'Host By Sophie' }],
          subject: '[Sign] ' + sigName + ' signed (' + signedCount + '/' + totalCount + ')',
          htmlContent: htmlBody,
          attachment: [{ content: packB64, name: 'sigpack-' + fileSafe + '.txt' }],
        };
        if (sigEmail.includes('@')) payload.replyTo = { email: sigEmail, name: sigName };

        let stored = false, emailed = false;

        // 1) Save the pack server-side (KV) — survives even if email fails
        if (env.SIGN_PACKS) {
          try {
            const key = 'pack:' + Date.now() + ':' + fileSafe;
            await env.SIGN_PACKS.put(key, packJson, {
              metadata: { name: sigName, email: sigEmail, signed: signedCount, total: totalCount, at: receivedAt },
              expirationTtl: 60 * 60 * 24 * 365, // keep 1 year
            });
            stored = true;
          } catch (e) { console.error('KV store error:', e); }
        }

        // 2) Email it via Brevo
        try {
          const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
              'api-key':      env.BREVO_API_KEY,
              'Content-Type': 'application/json',
              'accept':       'application/json',
            },
            body: JSON.stringify(payload),
          });
          if (brevoRes.ok) emailed = true;
          else console.error('Brevo error:', await brevoRes.text());
        } catch (e) { console.error('Brevo exception:', e); }

        // Success if the pack is safe by at least one channel
        if (stored || emailed) {
          return new Response(JSON.stringify({ ok: true, stored, emailed }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ...corsHeaders() },
          });
        }
        return jsonError('Could not deliver or store the pack', 502);

      } catch (err) {
        console.error('sign-pack exception:', err);
        return jsonError('Server error', 500);
      }
    }

    // ── Sign inbox (token-protected): list / download / delete stored packs ───
    if (url.pathname === '/sign-packs' || url.pathname === '/sign-pack-file' || url.pathname === '/sign-pack-delete') {
      if (!env.INBOX_TOKEN || url.searchParams.get('token') !== env.INBOX_TOKEN) {
        return jsonError('Unauthorized', 401);
      }
      if (!env.SIGN_PACKS) return jsonError('Storage not configured', 500);

      if (url.pathname === '/sign-packs') {
        const list = await env.SIGN_PACKS.list({ prefix: 'pack:' });
        const items = list.keys
          .map(k => ({ key: k.name, ...(k.metadata || {}) }))
          .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
        return new Response(JSON.stringify({ items }), {
          status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
        });
      }

      const key = url.searchParams.get('key');
      if (!key) return jsonError('Missing key', 400);

      if (url.pathname === '/sign-pack-file') {
        const val = await env.SIGN_PACKS.get(key);
        if (val === null) return jsonError('Not found', 404);
        return new Response(val, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Disposition': 'attachment; filename="' + key.replace(/[^a-zA-Z0-9._-]+/g, '_') + '.txt"',
            ...corsHeaders(),
          },
        });
      }

      // /sign-pack-delete
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      await env.SIGN_PACKS.delete(key);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }

    // ── Booking calendar: merged iCal feeds + manual entries (KV-backed) ──────
    //   Reads every configured iCal export (VRBO + Airbnb + Booking + tab.travel)
    //   server-side (no browser CORS limit), merges them, caches in KV, and
    //   refreshes lazily when the cache is older than 2h (or on demand).
    //   Optional: set env.CAL_KEY in Cloudflare to require a passcode.
    if (url.pathname === '/calendar-data') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: calCors() });
      }
      if (env.CAL_KEY) {
        const k = url.searchParams.get('k') || request.headers.get('x-cal-key') || '';
        if (k !== env.CAL_KEY) return calJson({ error: 'Unauthorized' }, 401);
      }
      if (!env.HBS_CAL) return calJson({ error: 'Calendar storage not configured' }, 500);

      try {
        if (request.method === 'GET') {
          return calJson(calStripFin(await calGetData(env, false)), 200);
        }
        if (request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const action = body.action || '';
          if (action === 'refresh') {
            return calJson(calStripFin(await calGetData(env, true)), 200);
          }
          if (action === 'booking') {
            const b = calCleanBooking(body);
            if (!b) return calJson({ error: 'Invalid booking' }, 400);
            const manual = (await env.HBS_CAL.get('manual', 'json')) || { bookings: [], apartments: [] };
            manual.bookings.push(b);
            await env.HBS_CAL.put('manual', JSON.stringify(manual));
            return calJson(calStripFin(await calGetData(env, false)), 200);
          }
          if (action === 'cancel') {
            const id = String(body.id || '').trim();
            const manual = (await env.HBS_CAL.get('manual', 'json')) || { bookings: [], apartments: [] };
            const before = manual.bookings.length;
            if (id) {
              manual.bookings = manual.bookings.filter(x => x.id !== id);
            } else {
              // Fallback for legacy entries saved before ids existed: match by prop+s+e+n
              const prop = String(body.prop || '').trim();
              const s = calIso(String(body.s || '')), e = calIso(String(body.e || ''));
              const n = String(body.n || '').trim();
              if (!prop || !s || !e) return calJson({ error: 'Missing id or prop/s/e' }, 400);
              manual.bookings = manual.bookings.filter(x => !(x.prop === prop && x.s === s && x.e === e && (!n || x.n === n)));
            }
            if (manual.bookings.length === before) return calJson({ error: 'Booking not found' }, 404);
            await env.HBS_CAL.put('manual', JSON.stringify(manual));
            return calJson(calStripFin(await calGetData(env, false)), 200);
          }
          if (action === 'note') {
            const prop = String(body.prop || '').trim();
            const s = calIso(String(body.s || '')), e = calIso(String(body.e || ''));
            const note = String(body.note || '').trim().slice(0, 300);
            if (!prop || !s || !e) return calJson({ error: 'Missing prop/dates' }, 400);
            const manual = (await env.HBS_CAL.get('manual', 'json')) || { bookings: [], apartments: [] };
            let hit = manual.bookings.find(x => x.prop === prop && x.s === s && x.e === e);
            if (hit) {
              hit.note = note;
            } else {
              manual.bookings.push({ id: crypto.randomUUID(), prop, s, e, n: '', t: 'note-only', pf: 'Direct', note, manual: true });
            }
            await env.HBS_CAL.put('manual', JSON.stringify(manual));
            return calJson(calStripFin(await calGetData(env, false)), 200);
          }
          if (action === 'apartment') {
            const name = String(body.name || '').trim();
            if (!name) return calJson({ error: 'Name required' }, 400);
            const bg = /^#[0-9a-fA-F]{6}$/.test(body.bg || '') ? body.bg : '#9DB4C7';
            const manual = (await env.HBS_CAL.get('manual', 'json')) || { bookings: [], apartments: [] };
            const exists = manual.apartments.some(a => a.name === name) || CAL_PROPS.some(p => p.name === name);
            if (!exists) {
              manual.apartments.push({ name, bg, fg: calFg(bg) });
              await env.HBS_CAL.put('manual', JSON.stringify(manual));
            }
            return calJson(calStripFin(await calGetData(env, false)), 200);
          }
          return calJson({ error: 'Unknown action' }, 400);
        }
        return new Response('Method not allowed', { status: 405 });
      } catch (err) {
        return calJson({ error: 'Calendar error' }, 500);
      }
    }

    // ── Live Google Reviews for HOST BY SOPHIE (Santa Cruz, Aruba) ────────────
    //   Environment variable required (Cloudflare → Settings → Variables):
    //     GOOGLE_PLACES_API_KEY  →  restricted to "Places API"
    //   Edge-cached 1h so the Places API is called only a handful of times/hour.
    if (url.pathname === '/google-reviews') {
      try {
        if (!env.GOOGLE_PLACES_API_KEY) return jsonError('Missing GOOGLE_PLACES_API_KEY', 500);
        const placeId = 'ChIJ_1VVvyZEb2cRhuMYu1waxgQ'; // HOST BY SOPHIE
        const apiUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&fields=name,rating,user_ratings_total,reviews&key=${env.GOOGLE_PLACES_API_KEY}`;
        const res = await fetch(apiUrl);
        const data = await res.json();
        if (data.status !== 'OK') return jsonError(data.status || 'Google API error', 502);

        const result = data.result || {};
        const reviews = (result.reviews || [])
          .sort((a, b) => b.time - a.time)
          .map(r => ({
            author: r.author_name,
            rating: r.rating,
            text: r.text,
            relativeTime: r.relative_time_description,
            time: r.time,
          }));

        return new Response(JSON.stringify({
          rating: result.rating,
          totalReviews: result.user_ratings_total,
          reviews,
        }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=3600, s-maxage=3600',
            ...corsHeaders(),
          },
        });
      } catch (err) {
        return jsonError('Server error', 500);
      }
    }

    // ── All other requests → serve static assets ──────────────────────────────
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },

  // ── Cron (every 2h): refresh the merged iCal feeds in the background ────────
  async scheduled(event, env, ctx) {
    if (env.HBS_CAL) ctx.waitUntil(calRefresh(env));
  },
};

// UTF-8 safe base64 for the JSON attachment
function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function escapeHtml(s) {
  return String(s).replace(/[<>&"']/g, c =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

// ══════════════════════════════════════════════════════════════════════════
// Booking calendar engine
// ══════════════════════════════════════════════════════════════════════════
// Each property has its brand colour and the pilot data as a `seed` fallback.
// The iCal export URLs are NOT stored here (they carry access tokens). They live
// in the Cloudflare secret CAL_FEEDS — a JSON map of { "<PROPERTY>": [ {pf,url} ] }.
// A property with no configured feed falls back to its `seed` events so the page
// is never blank; the moment its feed is present, live data replaces the seed.
const CAL_TTL_MS = 2 * 60 * 60 * 1000; // refresh feeds when cache older than 2h

const CAL_PROPS = [
  { name:'SWEET CHALET', bg:'#5DCAA5', fg:'#04342C',
    seed:[
      {s:'2025-10-25',e:'2025-11-01',n:'Scot',t:'res',pf:'VRBO'},
      {s:'2025-11-12',e:'2025-11-18',n:'Marcel',t:'res',pf:'VRBO'},
      {s:'2025-12-27',e:'2026-01-02',t:'block'},
      {s:'2026-02-01',e:'2026-02-06',n:'jay',t:'res',pf:'VRBO'},
      {s:'2026-02-08',e:'2026-02-17',n:'Travis',t:'res',pf:'VRBO'},
      {s:'2026-02-20',e:'2026-02-27',n:'Jay',t:'res',pf:'VRBO'},
      {s:'2026-04-14',e:'2026-04-18',n:'Nishauna',t:'res',pf:'VRBO'},
      {s:'2026-04-28',e:'2026-05-05',n:'Vickie',t:'res',pf:'VRBO'},
      {s:'2026-05-09',e:'2026-06-03',n:'Stas',t:'res',pf:'VRBO'},
      {s:'2026-06-06',e:'2026-06-10',n:'Brady',t:'res',pf:'VRBO'},
      {s:'2026-06-14',e:'2026-06-19',n:'Sara',t:'res',pf:'VRBO'},
      {s:'2026-06-24',e:'2026-06-28',n:'Hector Bayardo',t:'res',pf:'VRBO'},
      {s:'2026-08-19',e:'2026-08-26',n:'Edlira Hysenukaj',t:'res',pf:'Booking'},
      {s:'2026-09-04',e:'2026-09-09',n:'Jeremiah',t:'res',pf:'VRBO'} ] },
  { name:'BUBALI 13 L', bg:'#D8C6A6', fg:'#4A3A22',
    seed:[
      {s:'2026-03-24',e:'2026-04-06',t:'block'},
      {s:'2026-05-26',e:'2026-05-31',t:'block'},
      {s:'2026-06-03',e:'2026-06-16',t:'block'} ] },
  { name:'SOLARA SUITE', bg:'#7FD9E0', fg:'#04343B',
    seed:[] },
  { name:'ARUBA BREEZE C7', bg:'#F6D58E', fg:'#4A3604',
    seed:[] },
  { name:'TROPICAL HOUSE', bg:'#F0997B', fg:'#4A1B0C',
    seed:[
      {s:'2026-02-18',e:'2026-03-11',t:'block'},
      {s:'2026-08-17',e:'2026-08-20',n:'Telly',t:'res',pf:'VRBO'},
      {s:'2026-12-24',e:'2026-12-31',n:'Anatoly Plaks',t:'res',pf:'VRBO'} ] },
  { name:'LODGE #1 POOL SIDE', bg:'#9DB4C7', fg:'#1E2E3A',
    seed:[
      {s:'2025-12-05',e:'2025-12-19',n:'Tracey',t:'res',pf:'VRBO'},
      {s:'2026-03-06',e:'2026-03-10',n:'Amanda',t:'res',pf:'VRBO'},
      {s:'2026-03-24',e:'2026-04-02',n:'Len',t:'res',pf:'VRBO'},
      {s:'2027-01-31',e:'2027-02-08',n:'Carolyn',t:'res',pf:'VRBO'} ] },
  { name:'LODGE #2 EUCALYPTUS', bg:'#A4C2F4', fg:'#0C2E5A',
    seed:[
      {s:'2025-03-25',e:'2025-04-10',n:'Jean-Pierre',t:'res',pf:'VRBO'},
      {s:'2026-01-22',e:'2026-01-28',n:'Nicole',t:'res',pf:'VRBO'} ] },
  { name:'LODGE #3 FLAMINGO', bg:'#ED9DB4', fg:'#6B243E',
    seed:[
      {s:'2025-10-25',e:'2025-11-01',n:'Claudia',t:'res',pf:'VRBO'},
      {s:'2026-03-24',e:'2026-03-26',n:'Benjamin',t:'res',pf:'VRBO'},
      {s:'2026-04-02',e:'2026-04-09',n:'Carlos',t:'res',pf:'VRBO'} ] },
  { name:'LODGE #4 BANANAQUIT', bg:'#C0DD97', fg:'#27500A',
    seed:[] },
  { name:'LODGE #5 HOOIBERG', bg:'#9CCB8C', fg:'#173404',
    seed:[
      {s:'2025-08-12',e:'2025-08-27',n:'Miranda',t:'res',pf:'VRBO'},
      {s:'2025-12-15',e:'2025-12-25',n:'santiago',t:'res',pf:'VRBO'},
      {s:'2025-12-28',e:'2025-12-31',n:'wei',t:'res',pf:'VRBO'},
      {s:'2026-01-19',e:'2026-01-24',n:'Erin',t:'res',pf:'VRBO'},
      {s:'2026-04-04',e:'2026-04-11',n:'Tori',t:'res',pf:'VRBO'},
      {s:'2026-07-14',e:'2026-07-20',n:'Timothy',t:'res',pf:'VRBO'} ] },
];

// Feed URLs come from the encrypted CAL_FEEDS secret (never committed to git).
function calFeeds(env) {
  // CAL_FEEDS = original map; CAL_FEEDS_2 = extra properties added later
  // (kept separate so adding a property never overwrites the existing secret).
  const parse = v => { try { return v ? JSON.parse(v) : {}; } catch (e) { return {}; } };
  const a = parse(env.CAL_FEEDS), b = parse(env.CAL_FEEDS_2);
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = [...(out[k] || []), ...(b[k] || [])];
  return out;
}

async function calGetData(env, force) {
  let cache = await env.HBS_CAL.get('feeds', 'json');
  const stale = !cache || (Date.now() - (cache.updated || 0) > CAL_TTL_MS);
  if (force || stale) {
    try { cache = await calRefresh(env); }
    catch (e) { if (!cache) cache = { byProp: {}, updated: Date.now() }; }
  }
  const manual = (await env.HBS_CAL.get('manual', 'json')) || { bookings: [], apartments: [] };
  const feeds = calFeeds(env);
  const properties = CAL_PROPS.map(p => {
    // "Live" if either a legacy CAL_FEEDS entry is configured, or the HBS
    // Sync feed has ever produced an event for this property (flag persists
    // in the cache even on weeks with zero bookings, so it never reverts to
    // the static seed once real data has arrived).
    const hasFeeds = (feeds[p.name] || []).some(f => f && f.url) ||
      !!(cache.syncedProps && cache.syncedProps[p.name]);
    const events = (hasFeeds ? ((cache.byProp && cache.byProp[p.name]) || []) : (p.seed || [])).slice();
    manual.bookings.filter(b => b.prop === p.name)
      .forEach(b => calMergeManual(events, b));
    return { name: p.name, bg: p.bg, fg: p.fg, events };
  });
  (manual.apartments || []).forEach(a => {
    const events = manual.bookings.filter(b => b.prop === a.name)
      .map(b => ({ id: b.id, s: b.s, e: b.e, n: b.n, t: b.t, pf: b.pf, note: b.note }));
    properties.push({ name: a.name, bg: a.bg, fg: a.fg, events });
  });
  return { properties, updated: cache.updated || Date.now() };
}

async function calRefresh(env) {
  const feeds = calFeeds(env);
  const byProp = {};
  for (const p of CAL_PROPS) {
    const list = feeds[p.name] || [];
    const evs = [];
    for (const f of list) {
      if (!f || !f.url) continue;
      const url = String(f.url).replace(/^http:\/\//i, 'https://'); // force HTTPS
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'HBS-Calendar/1.0' } });
        if (r.ok) evs.push(...calParseICS(await r.text(), f.pf || 'Direct'));
      } catch (e) { /* skip unreachable feed, keep the rest */ }
    }
    byProp[p.name] = calDedupe(evs);
  }

  // ── HBS Sync feed: Gmail → cloud routine → Google Calendar "HBS Sync" ────
  // One shared iCal feed covering every property (multiplexed via SUMMARY
  // "PROPERTY | Guest | Platform"), used because the cloud routine that reads
  // Gmail can no longer reach hostbysophie.com directly. The feed URL lives
  // in the Cloudflare secret HBS_SYNC_ICAL_URL — never committed to git.
  // Rebuilt from scratch every run like the feeds above, so a cancelled
  // booking (removed from the feed) simply stops appearing — no separate
  // deletion bookkeeping needed.
  let previousCache = null;
  try { previousCache = await env.HBS_CAL.get('feeds', 'json'); } catch (e) { /* ignore */ }
  const syncedProps = { ...(previousCache && previousCache.syncedProps) };

  if (env.HBS_SYNC_ICAL_URL) {
    try {
      const r = await fetch(env.HBS_SYNC_ICAL_URL, { headers: { 'User-Agent': 'HBS-Calendar/1.0' } });
      if (r.ok) {
        const syncEvents = calParseHbsSyncICS(await r.text());
        const byPropSync = {};
        for (const ev of syncEvents) {
          (byPropSync[ev.prop] || (byPropSync[ev.prop] = [])).push(ev);
        }
        for (const propName of Object.keys(byPropSync)) {
          syncedProps[propName] = true;
          if (!byProp[propName]) byProp[propName] = [];
          for (const ev of byPropSync[propName]) {
            calMergeSyncEvent(byProp[propName], ev);
          }
        }
      } else {
        console.warn('HBS Sync: feed fetch failed, status', r.status);
      }
    } catch (e) { console.warn('HBS Sync: feed error', e); }
  }

  const data = { byProp, updated: Date.now(), syncedProps };
  await env.HBS_CAL.put('feeds', JSON.stringify(data));
  return data;
}

function calParseICS(text, pf) {
  const out = [];
  if (!text) return out;
  text = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, ''); // unfold folded lines
  const blocks = text.split('BEGIN:VEVENT').slice(1);
  for (const b of blocks) {
    const body = b.split('END:VEVENT')[0];
    const get = (k) => {
      const m = body.match(new RegExp('\\n' + k + '[^:\\n]*:([^\\n]*)'));
      return m ? m[1].trim() : '';
    };
    const s = calIso(get('DTSTART')), e = calIso(get('DTEND'));
    if (!s || !e) continue;
    const description = calUnescapeICS(get('DESCRIPTION'));
    const { t, n } = calClassify(get('SUMMARY'), description);
    const ev = { s, e, n, t, pf };
    // Owner/Tab blocks often carry the actual guest name only in the iCal
    // notes (DESCRIPTION), not the summary — keep a trimmed copy so the
    // calendar can surface it instead of a bare "Blocked".
    if (description) ev.note = description.slice(0, 160);
    out.push(ev);
  }
  return out;
}

// Parse the shared HBS Sync feed. Each VEVENT's SUMMARY is
// "PROPERTY | Guest name | Platform" (pipe-separated, exact property name,
// no fuzzy matching — the routine that writes these events already resolved
// the mapping). Anything that doesn't fit is skipped and logged, never guessed.
function calParseHbsSyncICS(text) {
  const out = [];
  if (!text) return out;
  text = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, ''); // unfold folded lines
  const validProps = CAL_PROPS.map(p => p.name);
  const blocks = text.split('BEGIN:VEVENT').slice(1);
  for (const b of blocks) {
    const body = b.split('END:VEVENT')[0];
    const get = (k) => {
      const m = body.match(new RegExp('\\n' + k + '[^:\\n]*:([^\\n]*)'));
      return m ? m[1].trim() : '';
    };
    const summary = get('SUMMARY');
    const parts = summary.split('|').map(s => s.trim());
    if (parts.length < 3) {
      console.warn('HBS Sync: summary has fewer than 3 fields, skipped:', summary);
      continue;
    }
    const [propRaw, guestRaw, platformRaw] = parts;
    if (!validProps.includes(propRaw)) {
      console.warn('HBS Sync: unrecognised property, skipped:', propRaw);
      continue;
    }
    const s = calIso(get('DTSTART')), e = calIso(get('DTEND'));
    if (!s || !e) {
      console.warn('HBS Sync: missing/unparseable dates, skipped:', summary);
      continue;
    }
    const pf = ['Airbnb', 'Booking', 'VRBO', 'Direct'].includes(platformRaw) ? platformRaw : 'Direct';
    const ev = { uid: get('UID'), prop: propRaw, s, e, n: guestRaw, pf, t: 'res', note: calSyncNote(get('DESCRIPTION')) };
    const fin = calSyncFin(get('DESCRIPTION'));
    if (fin) ev.fin = fin;
    out.push(ev);
  }
  return out;
}

// Pull only the "note:" line out of an HBS Sync DESCRIPTION (line-based
// "key: value", one per RFC5545-escaped newline). Unrecognised keys (e.g.
// "source:") are ignored on purpose, so the format stays extensible.
function calSyncNote(description) {
  if (!description) return '';
  for (const raw of description.split(/\\n/)) {
    const line = raw.replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\').trim();
    const m = line.match(/^note:\s*(.*)$/i);
    if (m) return m[1].trim();
  }
  return '';
}

// Merge one HBS-Sync-sourced booking into a property's live event list.
// If a platform-feed entry already covers the exact same date range with a
// blank/generic guest name, enrich it in place (name/platform/note) instead
// of stacking a duplicate bar — same behaviour as calMergeManual() below.
function calMergeSyncEvent(events, ev) {
  // Same property + exact same dates = same stay (platform iCal copy). Enrich it.
  const match = events.find(e => e.s === ev.s && e.e === ev.e && (e.t === 'res' || (ev.fin && !e.n)));
  if (match) {
    match.t = 'res';
    if (ev.n) match.n = ev.n;
    match.pf = ev.pf;
    if (ev.note) match.note = ev.note;
    if (ev.fin) match.fin = ev.fin;
    match.uid = ev.uid;
  } else {
    events.push(ev);
  }
}

// Unescape iCal TEXT value escaping (RFC 5545): \n \, \; \\
function calUnescapeICS(v) {
  return (v || '')
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function calIso(v) {
  const m = (v || '').match(/(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? (m[1] + '-' + m[2] + '-' + m[3]) : '';
}

function calClassify(summary, description) {
  const s = (summary || '').toLowerCase();
  if (/not available|unavailable|blocked|closed|owner|maintenance/.test(s)) {
    // A block usually carries no guest info — but owner blocks and blocks
    // synced from Tab sometimes tuck the guest's name after the standard
    // boilerplate in the summary, or in the DESCRIPTION notes. Recover it
    // when we can, so the calendar shows a name instead of a bare "Blocked".
    let n = '';
    const m1 = (summary || '').match(/(?:not available|unavailable|blocked|closed|owner)\s*[-–—:]\s*(.+)/i);
    if (m1 && m1[1].trim()) n = m1[1].trim();
    if (!n && description) {
      const m2 = description.match(/(?:guest|name|reserved by|booked by)\s*[:\-]\s*([^,;\n]+)/i);
      if (m2 && m2[1].trim()) n = m2[1].trim();
    }
    return { t: 'block', n };
  }
  let n = '';
  const m = summary.match(/reserved\s*[-–—:]\s*(.+)/i);
  if (m) n = m[1].trim();
  else if (summary && !/^reserved$/i.test(summary) && !/^airbnb/i.test(summary) && !/^booking/i.test(summary)) n = summary.trim();
  return { t: 'res', n };
}

function calDedupe(evs) {
  const map = {};
  for (const e of evs) {
    const k = e.s + '|' + e.e;
    if (!map[k]) map[k] = e;
    else if (!map[k].n && e.n) map[k] = e; // prefer the copy that carries a guest name
  }
  return Object.values(map).sort((a, b) => (a.s < b.s ? -1 : 1));
}

// Merge a manual booking into a property's event list: if a feed/seed event
// already covers the exact same date range, enrich it in place (name/platform/note)
// instead of stacking a duplicate bar on the calendar. Otherwise append as new.
function calMergeManual(events, b) {
  const noteOnly = b.t === 'note-only';
  const match = events.find(e => e.s === b.s && e.e === b.e && (noteOnly || e.t === b.t));
  if (match) {
    if (b.n) match.n = b.n;
    if (b.pf && !noteOnly) match.pf = b.pf;
    if (b.note) match.note = b.note;
    match.manualId = b.id;
  } else if (!noteOnly) {
    events.push({ id: b.id, s: b.s, e: b.e, n: b.n, t: b.t, pf: b.pf, note: b.note });
  }
  // if noteOnly and nothing matched, the note is silently dropped (no event to attach it to)
}

function calCleanBooking(b) {
  const prop = String(b.prop || '').trim();
  const s = calIso(String(b.s || '')), e = calIso(String(b.e || ''));
  if (!prop || !s || !e || e <= s) return null;
  const t = b.t === 'block' ? 'block' : 'res';
  const n = String(b.n || '').trim();
  if (t === 'res' && !n) return null;
  const pf = ['Airbnb', 'Booking', 'VRBO', 'Direct'].includes(b.pf) ? b.pf : 'Direct';
  const note = String(b.note || '').trim().slice(0, 300);
  const id = (b.id && typeof b.id === 'string') ? b.id : crypto.randomUUID();
  return { id, prop, s, e, n, t, pf, note, manual: true };
}

function calFg(hex) {
  hex = hex.replace('#', '');
  const r = parseInt(hex.substr(0, 2), 16) / 255,
        g = parseInt(hex.substr(2, 2), 16) / 255,
        b = parseInt(hex.substr(4, 2), 16) / 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 0.55 ? '#1C2B36' : '#FFFFFF';
}

function calCors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-cal-key',
  };
}

function calJson(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...calCors() },
  });
}

// ══════════════════════════════════════════════════════════════════════════
// Owner portal — /portal-api/*
// ══════════════════════════════════════════════════════════════════════════
// Security model
//   • No password or owner data ships in portal.html. Login is checked here.
//   • Password hashes (PBKDF2-SHA256) live in the Cloudflare secret
//     PORTAL_USERS = {"email":"pbkdf2$<iter>$<salt b64>$<hash b64>", ...}
//   • Sessions are an HMAC-signed, HttpOnly cookie (secret PORTAL_SECRET).
//   • Each owner only ever receives the bookings of their own property.
//   • Failed logins are throttled per IP (KV HBS_CAL, 15 min window).
// Booking prices come from the HBS Sync feed (DESCRIPTION "price:" / "fee:"
// lines written by the daily calendar routine) and are only exposed here,
// never through the public /calendar-data endpoint.

const PORTAL_COOKIE = 'hbs_portal';
const PORTAL_SESSION_DAYS = 7;
const PORTAL_MAX_FAILS = 8;
const PORTAL_HBS_RATE = 0.15; // default HBS commission, on rent excluding cleaning (override per property with `hbs`)

// Platform commission used when the exact fee is not known
const PORTAL_PLATFORM_RATE = { Airbnb: 0.155, VRBO: 0.16, Booking: 0.17, Direct: 0 };

// Properties shown in the portal. cleaning = cleaning fee charged per stay (USD)
const PORTAL_PROPS = {
  'SWEET CHALET': { label: 'Sweet Chalet — San Fuego 28R', cleaning: 75 },
  'BUBALI 13 L':  { label: 'Bubali 13L',                   cleaning: 80 },
  'SOLARA SUITE': { label: 'Solara Suite',                 cleaning: 80 },
  'ARUBA BREEZE C7': { label: 'Aruba Breeze C7',             cleaning: 150, hbs: 0.25 },
};

// Accounts (no secrets here — passwords are in PORTAL_USERS)
const PORTAL_ACCOUNTS = {
  'hostbysophie@gmail.com':       { name: 'Sophie',   props: 'ALL' },
  'sguenegou@gmail.com':          { name: 'Stéphane', props: ['SWEET CHALET'] },
  'richicarrental@gmail.com':     { name: 'Richi',    props: ['BUBALI 13 L'] },
  'ivettelara_mx@yahoo.com.mx':   { name: 'Ivette & Jérôme', props: ['SOLARA SUITE'] },
  'jerome.luciani@hilton.com':    { name: 'Ivette & Jérôme', props: ['SOLARA SUITE'] },
  'blaflamme44@gmail.com':        { name: 'Brooke & Attila', props: ['ARUBA BREEZE C7'] },
  'attila@bergou.email':          { name: 'Brooke & Attila', props: ['ARUBA BREEZE C7'] },
};

// Promotions & extras shown under the bookings table (hidden when empty).
// { label: 'Early check-in', value: '+$40 · 100% to owner' }
const PORTAL_EXTRAS = {
  'SWEET CHALET': [],
  'BUBALI 13 L':  [],
  'SOLARA SUITE': [],
  'ARUBA BREEZE C7': [],
};

async function portalHandle(request, env, url) {
  const path = url.pathname.replace('/portal-api/', '');
  try {
    if (!env.PORTAL_SECRET || !env.PORTAL_USERS) return portalJson({ error: 'Portal not configured' }, 503);

    if (path === 'login') {
      if (request.method !== 'POST') return portalJson({ error: 'Method not allowed' }, 405);
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return portalJson({ error: 'Forbidden' }, 403);

      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const failKey = 'plf:' + ip;
      const fails = env.HBS_CAL ? parseInt((await env.HBS_CAL.get(failKey)) || '0', 10) : 0;
      if (fails >= PORTAL_MAX_FAILS) return portalJson({ error: 'Too many attempts. Please try again in 15 minutes.' }, 429);

      const body = await request.json().catch(() => ({}));
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      let users = {};
      try { users = JSON.parse(env.PORTAL_USERS); } catch (e) { /* misconfigured */ }
      // PORTAL_USERS_2 = accounts added later (kept separate so the original secret is never overwritten)
      try { if (env.PORTAL_USERS_2) users = { ...users, ...JSON.parse(env.PORTAL_USERS_2) }; } catch (e) { /* misconfigured */ }

      const ok = !!PORTAL_ACCOUNTS[email] && !!users[email] && password.length > 0 &&
                 await portalVerifyPassword(password, users[email]);
      if (!ok) {
        if (env.HBS_CAL) await env.HBS_CAL.put(failKey, String(fails + 1), { expirationTtl: 900 });
        return portalJson({ error: 'Incorrect email or password.' }, 401);
      }
      const exp = Date.now() + PORTAL_SESSION_DAYS * 86400000;
      const token = await portalSign(env, { u: email, exp });
      return portalJson({ ok: true }, 200, {
        'Set-Cookie': `${PORTAL_COOKIE}=${token}; Path=/; Max-Age=${PORTAL_SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Strict`,
      });
    }

    if (path === 'logout') {
      return portalJson({ ok: true }, 200, {
        'Set-Cookie': `${PORTAL_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
      });
    }

    // Everything below requires a valid session
    const session = await portalSession(request, env);
    if (!session) return portalJson({ error: 'Not signed in' }, 401);
    const account = PORTAL_ACCOUNTS[session.u];
    if (!account) return portalJson({ error: 'Not signed in' }, 401);

    if (path === 'me' && request.method === 'GET') {
      const allowed = account.props === 'ALL' ? Object.keys(PORTAL_PROPS) : account.props;
      const data = env.HBS_CAL ? await calGetData(env, false) : { properties: [] };
      const today = new Date().toISOString().slice(0, 10);
      const properties = allowed.map(name => {
        const cfg = PORTAL_PROPS[name] || { label: name, cleaning: 0 };
        const p = (data.properties || []).find(x => x.name === name) || { events: [] };
        const bookings = (p.events || [])
          .filter(ev => ev.t === 'res' && ev.e > today)
          .sort((a, b) => (a.s < b.s ? -1 : 1))
          .map(ev => portalBooking(ev, cfg));
        // Blocked dates (owner stays, closed periods) — dates only, no details
        const blocks = (p.events || [])
          .filter(ev => ev.t !== 'res' && ev.e > today)
          .map(ev => ({ s: ev.s, e: ev.e }));
        return {
          name, label: cfg.label, color: p.bg || '#1A4A6B',
          bookings, blocks,
          extras: (PORTAL_EXTRAS[name] || []).filter(x => x && x.label),
        };
      });
      return portalJson({ name: account.name, email: session.u, admin: account.props === 'ALL', properties, updated: data.updated || null }, 200);
    }

    return portalJson({ error: 'Not found' }, 404);
  } catch (err) {
    return portalJson({ error: 'Server error' }, 500);
  }
}

// One upcoming stay, with an estimated owner net when a price is known.
function portalBooking(ev, cfg) {
  const nights = Math.round((Date.parse(ev.e) - Date.parse(ev.s)) / 86400000);
  const first = String(ev.n || '').trim().split(/\s+/)[0] || ''; // first name only
  const out = { s: ev.s, e: ev.e, nights, guest: first, pf: ev.pf || 'Direct' };
  const f = ev.fin;
  if (f && f.promo) out.promo = f.promo;
  if (f && (f.received || f.price || f.payout)) {
    // Owner net = what HBS hands back to the owner:
    //   (amount actually received from the platform − cleaning cost) × 85%  (HBS keeps 15%).
    // Received: explicit "received:" line, else Airbnb/VRBO payout (price − platform fee),
    // else Booking/Direct price. Booking pays the full amount and HBS pays its commission
    // separately, so that commission is deducted here, from "received:" or from the price.
    // Cleaning = what HBS pays the cleaning company for this property (not the fee charged to the guest)
    const cleaning = cfg.cleaning || 0;
    let received;
    if (f.received != null) received = f.received;
    else if (f.payout != null) received = f.payout;
    else if (out.pf === 'Airbnb' || out.pf === 'VRBO') {
      received = f.price - (f.fee != null ? f.fee : f.price * (PORTAL_PLATFORM_RATE[out.pf] || 0));
    } else received = f.price;
    if (out.pf === 'Booking' && f.payout == null) {
      received -= f.fee != null ? f.fee : received * PORTAL_PLATFORM_RATE.Booking;
    }
    // HBS 15% is taken on what remains after the cleaning cost
    const net = (received - cleaning) * (1 - (cfg.hbs != null ? cfg.hbs : PORTAL_HBS_RATE));
    // What the guest paid in total (Booking: Total price; VRBO: "Paiement total du voyageur")
    const paid = f.paid != null ? f.paid : (out.pf === 'Booking' && f.received != null ? f.received : (f.price || received));
    out.paid = portalRound(paid);
    out.total = portalRound(received);
    out.net = portalRound(net);
  }
  return out;
}

function portalRound(n) { return Math.round(n * 100) / 100; }

// ── Sessions ────────────────────────────────────────────────────────────────
async function portalHmacKey(env) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.PORTAL_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function portalB64url(bytes) {
  let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function portalFromB64url(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Uint8Array.from(atob(str), c => c.charCodeAt(0));
}

async function portalSign(env, payload) {
  const body = portalB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await portalHmacKey(env), new TextEncoder().encode(body));
  return body + '.' + portalB64url(sig);
}

async function portalSession(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + PORTAL_COOKIE + '=([^;]+)'));
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await portalHmacKey(env),
      portalFromB64url(sig), new TextEncoder().encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(portalFromB64url(body)));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) { return null; }
}

// ── Passwords: "pbkdf2$<iterations>$<salt b64>$<hash b64>" ───────────────────
async function portalVerifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iter = parseInt(parts[1], 10);
  const salt = Uint8Array.from(atob(parts[2]), c => c.charCodeAt(0));
  const expected = Uint8Array.from(atob(parts[3]), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, key, expected.length * 8));
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

function portalJson(obj, status, extra) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(extra || {}) },
  });
}

// ── Price fields of an HBS Sync event DESCRIPTION ───────────────────────────
//   price: <booking amount USD, excl. guest service fees>   fee: <platform commission USD>
//   payout: <host payout USD>   cleaning: <cleaning fee USD>   promo: <discount, e.g. -10% early booking>
function calSyncFin(description) {
  if (!description) return null;
  const fin = {};
  for (const raw of description.split(/\\n|\n/)) {
    const line = raw.replace(/\\,/g, ',').replace(/\;/g, ';').trim();
    const m = line.match(/^(price|fee|payout|received|paid|cleaning|ref|promo)\s*:\s*(.+)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'ref') { fin.ref = m[2].trim().slice(0, 40); continue; }
    if (k === 'promo') { fin.promo = m[2].trim().slice(0, 40); continue; }
    const v = parseFloat(m[2].replace(/[^0-9.\-]/g, ''));
    if (isFinite(v) && v >= 0) fin[k] = v;
  }
  return (fin.price || fin.payout || fin.received || fin.paid || fin.promo) ? fin : null;
}

// Remove price data before anything leaves through the public calendar API.
function calStripFin(data) {
  (data.properties || []).forEach(p => (p.events || []).forEach(ev => { delete ev.fin; }));
  return data;
}
