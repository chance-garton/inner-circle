// InnerVerse Inner Circle: members-only chat.
// One Worker serves the app page, image uploads and the WebSocket; one
// Durable Object per room keeps the messages, profiles and moderation state
// in its own SQLite storage. Sign-in reuses the Plus+ session the
// innerverse-plus Worker already issues (Memberful or Patreon).

import APP_HTML from './app.html';

const INITIATOR_CUTOFF = Date.UTC(2027, 0, 1); // joined before 1 Jan 2027
const MAX_TEXT = 2000;
const MAX_IMAGE = 8 * 1024 * 1024;
// Members' video (2026-11-26): a clip is shrunk on the member's device, then uploaded in pieces straight into
// the same private storage as the photos (a piece that fails goes again on its own), and played from a
// signed link that lasts half a day. Kept in step with the VIDEO_ numbers in app.html.
const MAX_VIDEO = 200 * 1024 * 1024; // a stored clip (a shrunk five minutes is under 100 MB; the rest is room for a clip a device could not shrink)
const VIDEO_PART = 5 * 1024 * 1024; // the size of each uploaded piece (the storage's minimum for all but the last)
const VIDEO_MAX_SECONDS = 300;
const VIDEO_LINK_MS = 12 * 3600 * 1000;
const VIDEO_KEY = /^circle\/[0-9a-f-]{36}\.(mp4|mov|webm)$/;
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
const PAGE = 50;
const LOOKING_MS = 65 * 1000; // a screen silent this long is not looking, so its member gets the push
// Episode rooms (2026-10-10): every episode can have a room, keyed by its free slug ('ep:<slug>'; '' is
// Inner Circle Chat). A member's room list holds only the newest few episodes and the rooms they have
// posted or reacted in; everything else is reached from the episode page or the room search.
const NEWEST_ROOMS = 4;
const ROOM_SKIP_SHOWS = ['Chance Guest Spots']; // never spotlighted as a newest room (still open from the page)
const DATA_DEFAULT = 'https://raw.githubusercontent.com/chance-garton/innerverse-data/main/';
const chicagoDay = () => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()); } catch (e) { return new Date().toISOString().slice(0, 10); } };
// Quick reactions shown first; any single real emoji is accepted.
const REACTIONS = ['\u2764\uFE0F', '\uD83D\uDE02', '\uD83D\uDD25', '\uD83E\uDD2F', '\uD83D\uDE4F', '\u2728', '\uD83D\uDC4D'];
const OLD_REACTIONS = { heart: '\u2764\uFE0F', flame: '\uD83D\uDD25', eye: '\uD83D\uDC41\uFE0F', spark: '\u2728', laugh: '\uD83D\uDE02', aha: '\uD83D\uDCA1' };
function isEmoji(k) {
  if (typeof k !== 'string' || !k || k.length > 32) return false;
  if (!/^[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\u20e3\u{E0020}-\u{E007F}]+$/u.test(k)) return false;
  return /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(k);
}
// Super Chat (2026-11-09): a paid message, colour and spotlight time set by the amount (cents).
// Kept in step with SUP_TIERS in app.html.
const SUP_MIN = 300, SUP_MAX = 50000;
const SUP_TIERS = [ // [from cents, spotlight minutes]
  [10000, 60], [5000, 30], [2500, 15], [1000, 5], [500, 1], [0, 0],
];
const supMinutes = c => (SUP_TIERS.find(t => c >= t[0]) || [0, 0])[1];
const money = c => '$' + (c % 100 ? (c / 100).toFixed(2) : String(c / 100));
const SIGNS = ['', 'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces'];
// The symbols a member can have as their picture. Kept in step with SYMBOL_SET in app.html (build-page.py checks)
// and with the Plus+ account page (innerverse-members, src/symbols.js), which only offers what this list has.
const SYMBOLS = [
  'aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo', 'libra', 'scorpio', 'sagittarius', 'capricorn', 'aquarius', 'pisces',
  'gold', 'silver', 'mercury', 'venus', 'mars', 'jupiter', 'saturn',
  'triangle', 'water', 'air', 'earth', 'sulfur', 'salt', 'stone',
  'sun', 'moon', 'eye', 'star', 'leaf', 'ouroboros', 'fork',
];

// >>> links: the same text stands in worker.js and app.html, and build-page.py checks that it does
const LINK_KINDS = {
  website: { name: 'Website', hint: 'yoursite.com' },
  instagram: { name: 'Instagram', host: /(^|\.)(instagram\.com|instagr\.am)$/, ok: /^[A-Za-z0-9._]{1,30}$/, base: 'https://www.instagram.com/' },
  youtube: { name: 'YouTube', host: /(^|\.)youtube\.com$/, ok: /^(@[\p{L}\p{N}._-]{2,60}|(channel|c|user)\/[\w-]{2,60})$/u, base: 'https://www.youtube.com/' },
  tiktok: { name: 'TikTok', host: /(^|\.)tiktok\.com$/, ok: /^[\w.]{2,24}$/, base: 'https://www.tiktok.com/@' },
  x: { name: 'X', host: /(^|\.)(x|twitter)\.com$/, ok: /^\w{1,15}$/, base: 'https://x.com/' },
  facebook: { name: 'Facebook', host: /(^|\.)(facebook|fb)\.com$/, ok: /^([A-Za-z0-9.]{2,60}|share\/[\w-]{5,40})$/, base: 'https://www.facebook.com/' },
  substack: { name: 'Substack', host: /(^|\.)substack\.com$/, ok: /^(@[\w-]{2,60}|[a-z0-9-]{2,60}\.substack\.com)$/, base: 'https://substack.com/' },
  telegram: { name: 'Telegram', host: /(^|\.)(t|telegram)\.me$/, ok: /^\w{4,32}$/, base: 'https://t.me/' },
};
// Addresses of a post, a video or a group, not of a person.
const NOT_A_PERSON = /^(p|reel|reels|stories|explore|watch|shorts|playlist|live|feed|results|embed|groups|events|photo|photos|video|videos|status|search|home|intent|hashtag|[a-z]+\.php)$/i;
// '' when nothing is typed, null when it is not that kind of page, otherwise the part to keep.
function tidyLink(kind, raw) {
  const K = LINK_KINDS[kind]; let s = String(raw == null ? '' : raw).trim();
  if (!K || s.length > 300 || /\s/.test(s)) return null;
  if (!s) return '';
  const whole = /^https?:\/\//i.test(s);
  if (kind === 'website' || whole || K.host.test(s.split('/')[0].toLowerCase())) {
    let u; try { u = new URL(whole ? s : 'https://' + s); } catch (e) { return null; }
    if (u.username || u.password || u.port) return null;
    if (kind === 'website') {
      if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(u.hostname)) return null;
      s = 'https://' + u.hostname + (u.pathname === '/' ? '' : u.pathname) + u.search;
      return s.length <= 200 ? s : null;
    }
    if (!K.host.test(u.hostname)) return null;
    const p = u.pathname.split('/').filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch (e) { return x; } });
    if (kind === 'substack' && !/^(www\.)?substack\.com$/.test(u.hostname)) s = u.hostname;
    else if (kind === 'facebook' && p[0] === 'profile.php') s = u.searchParams.get('id') || '';
    else if (kind === 'facebook' && p[0] === 'people') s = p[2] || '';
    else if ((kind === 'facebook' && p[0] === 'share') || (kind === 'youtube' && /^(channel|c|user)$/.test(p[0]))) s = p.slice(0, 2).join('/');
    else s = NOT_A_PERSON.test(p[0] || '') ? '' : p[0] || '';
    if (!s) return null;
  }
  if (kind === 'youtube') { if (!/^@|\//.test(s)) s = '@' + s; }
  else if (kind === 'substack') { if (!/^@|\.substack\.com$/.test(s)) s = '@' + s; }
  else s = s.replace(/^@/, '');
  return K.ok.test(s) ? s : null;
}
function linkUrl(kind, v) {
  if (kind === 'website') return v;
  if (kind === 'substack' && v[0] !== '@') return 'https://' + v;
  return LINK_KINDS[kind].base + encodeURI(v);
}
// <<< links
// Links come from a member's own typing, so each one is checked here whatever the page already did.
// Gives { links } to store, or { bad } with the name of the first place that does not look right.
function cleanLinks(raw) {
  const links = {};
  for (const k of Object.keys(LINK_KINDS)) {
    const v = raw && typeof raw === 'object' && typeof raw[k] === 'string' ? tidyLink(k, raw[k]) : '';
    if (v === null) return { bad: LINK_KINDS[k].name };
    if (v) links[k] = v;
  }
  return { links };
}

// ---------------------------------------------------------------- auth

const authCache = new Map(); // token -> { at, who }

async function verify(token, env) {
  if (!token || typeof token !== 'string' || token.length > 4096) return null;
  if (env.DEV_AUTH === '1' && token.startsWith('dev.')) {
    const [, id, name, ...rest] = token.split('.');
    const email = rest.join('.');
    return { uid: 'm:' + id, email: (email || id + '@example.com').toLowerCase(), name: decodeURIComponent(name || id), source: 'dev', entitled: true };
  }
  const hit = authCache.get(token);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.who;
  let who = null;
  try {
    // A Worker cannot reach another Worker on the same account through its workers.dev
    // address (Cloudflare error 1042), so use the service binding when it exists.
    const init = { headers: { Authorization: 'Bearer ' + token } };
    const r = env.AUTH_SVC ? await env.AUTH_SVC.fetch(env.AUTH_URL + '/auth/status', init) : await fetch(env.AUTH_URL + '/auth/status', init);
    if (r.ok) {
      const s = await r.json();
      if (s && s.signedIn) {
        const email = String(s.email || '').toLowerCase();
        who = {
          uid: 'm:' + (await sha(email || s.name || token)).slice(0, 24),
          email, name: s.name || '', source: s.source || 'memberful', entitled: !!s.entitled,
        };
      }
    }
  } catch (e) { /* fall through: not signed in */ }
  authCache.set(token, { at: Date.now(), who });
  if (authCache.size > 5000) authCache.clear();
  return who;
}

async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function bearer(req) {
  const h = req.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

// ---------------------------------------------------------------- web push

const b64u = buf => { const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64 = str => { let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
const cat = (...arrs) => { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let i = 0; for (const a of arrs) { o.set(a, i); i += a.length; } return o; };
const utf8 = t => new TextEncoder().encode(t);
async function hmac256(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function encryptPush(sub, payload) {
  const uaPub = ub64(sub.p256dh), authSecret = ub64(sub.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hmac256(await hmac256(authSecret, shared), cat(utf8('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac256(salt, ikm);
  const cek = (await hmac256(prk, cat(utf8('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac256(prk, cat(utf8('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(utf8(payload), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, ct);
}
async function vapidHeader(endpoint, vapid) {
  const head = b64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:chance@innerversepodcast.com' })));
  const key = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(head + '.' + claims)));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.pub}`;
}
async function sendPush(sub, payload, vapid) {
  const body = await encryptPush(sub, payload);
  return fetch(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high',
    Authorization: await vapidHeader(sub.endpoint, vapid) } });
}

// ---------------------------------------------------------------- Stripe (Super Chat)

function formBody(obj, pre, out) {
  out = out || [];
  for (const [k, v] of Object.entries(obj)) {
    const key = pre ? `${pre}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') formBody(v, key, out); else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}
async function stripe(env, method, path, params) {
  const r = await fetch('https://api.stripe.com/v1/' + path + (method === 'GET' && params ? '?' + formBody(params) : ''), {
    method, headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20' },
    body: method === 'GET' ? undefined : formBody(params || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Stripe ' + r.status);
  return j;
}
async function stripeSigOk(raw, header, secret) {
  const parts = Object.fromEntries(header.split(',').map(x => x.split('=')).filter(x => x.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = header.split(',').filter(x => x.trim().startsWith('v1=')).map(x => x.trim().slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 600) return false;
  const mac = await hmac256(utf8(secret), utf8(t + '.' + raw));
  const hex = [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
  return sigs.includes(hex);
}

// ---------------------------------------------------------------- members' video

// The key that signs video links lives in the room (like the push keys), so there is no secret to set.
let videoKeyBytes = null;
async function videoSig(env, key, exp) {
  if (!videoKeyBytes) {
    const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
    const j = await (await room.fetch(new Request('https://room/media-key'))).json();
    videoKeyBytes = ub64(j.key);
  }
  return b64u(await hmac256(videoKeyBytes, utf8(key + '\n' + exp)));
}
const videoSizes = new Map(); // key -> bytes (a stored clip never changes)
async function videoSize(env, key) {
  if (videoSizes.has(key)) return videoSizes.get(key);
  const h = await env.MEDIA.head(key);
  if (!h) return -1;
  if (videoSizes.size > 2000) videoSizes.clear();
  videoSizes.set(key, h.size);
  return h.size;
}
// "bytes=a-b", "bytes=a-" or "bytes=-n" against a file of `size` bytes: the piece to send, null for none asked, 'bad' for one that cannot be met
function byteRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) { const n = Number(m[2]); if (!n) return 'bad'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (start >= size || start > end) return 'bad';
  return { offset: start, length: end - start + 1 };
}
const videoStarts = new Map(); // uid -> times of their recent uploads
function videoLimited(uid) {
  const now = Date.now();
  const list = (videoStarts.get(uid) || []).filter(t => now - t < 10 * 60 * 1000);
  if (list.length >= 12) { videoStarts.set(uid, list); return true; }
  list.push(now); videoStarts.set(uid, list);
  if (videoStarts.size > 5000) videoStarts.clear();
  return false;
}

// ---------------------------------------------------------------- worker

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const origin = req.headers.get('Origin') || '';
    const allowed = [url.origin].concat(String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean));
    const okOrigin = !origin || allowed.includes(origin);
    const cors = okOrigin && origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      if (!okOrigin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: Object.assign({}, cors, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '86400' }) });
    }
    const res = await route(req, env, url, path, okOrigin);
    if (!cors['Access-Control-Allow-Origin'] || res.status === 101) return res;
    const out = new Response(res.body, res);
    for (const k in cors) out.headers.set(k, cors[k]);
    return out;
  },
};

async function route(req, env, url, path, okOrigin) {
  {

    if (path === '/' || path === '/index.html') {
      return new Response(APP_HTML.replace('__AUTH_URL__', env.AUTH_URL).replace('__DEV__', env.DEV_AUTH === '1' ? '1' : '0'), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (path === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      if (!okOrigin) return new Response('Origin not allowed', { status: 403 });
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(req);
    }

    if (path === '/api/push/key' && req.method === 'GET') {
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/push-key'));
    }

    if ((path === '/api/push/subscribe' || path === '/api/push/unsubscribe' || path === '/api/push/test' || path === '/api/unfurl') && req.method === 'POST') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      let body = {}; try { body = await req.json(); } catch (e) { /* empty */ }
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/' + path.split('/').pop(), { method: 'POST', body: JSON.stringify({ uid: who.uid, body }) }));
    }

    // ---- sign-in handoff for the home-screen app. On iPhone a login started from the app can finish in
    // Safari (Patreon especially), which has its own storage, so the app never sees it. The app makes
    // a one-time code and sends the login back to /app/handoff.html?h=<code>; that page (in Safari)
    // posts the sign-in here, and the app, which has been asking with the same code, collects it.
    if (path === '/api/handoff' && req.method === 'POST') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      let body = {}; try { body = await req.json(); } catch (e) { /* empty */ }
      const h = String(body.h || ''), token = String(body.token || '');
      if (!/^[A-Za-z0-9_-]{22,64}$/.test(h)) return json({ error: 'bad code' }, 400);
      const who = await verify(token, env);
      if (!who) return json({ error: 'not signed in' }, 401);
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/handoff-put', { method: 'POST', body: JSON.stringify({ h, token }) }));
    }
    if (path === '/api/handoff' && req.method === 'GET') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const h = url.searchParams.get('h') || '';
      if (!/^[A-Za-z0-9_-]{22,64}$/.test(h)) return json({ error: 'bad code' }, 400);
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/handoff-get', { method: 'POST', body: JSON.stringify({ h }) }));
    }

    // ---- a member's own library: saved episodes and private notes (members only, follows them
    // between the app and the site; keyed by the member, never shown to anyone else)
    if (path === '/api/library') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      let body = {};
      if (req.method === 'POST') { try { body = await req.json(); } catch (e) { /* empty */ } }
      else if (req.method !== 'GET') return json({ error: 'method' }, 405);
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/' + (req.method === 'GET' ? 'lib-get' : 'lib-set'), { method: 'POST', body: JSON.stringify({ uid: who.uid, body }) }));
    }

    // ---- a member's own chat profile, read and edited from the Plus+ account page (2026-12). Same rules as
    // the profile screen in the chat; only someone who has already joined the chat has a profile to edit.
    if (path === '/api/profile') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      let body = {};
      if (req.method === 'POST') { try { body = await req.json(); } catch (e) { /* empty */ } }
      else if (req.method !== 'GET') return json({ error: 'method' }, 405);
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/' + (req.method === 'GET' ? 'profile-get' : 'profile-set'), { method: 'POST', body: JSON.stringify({ uid: who.uid, body }) }));
    }

    // ---- Super Chat: a member pays (Stripe embedded Checkout) and the message posts once the payment clears
    if ((path === '/api/super/start' || path === '/api/super/confirm') && req.method === 'POST') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      let body = {}; try { body = await req.json(); } catch (e) { /* empty */ }
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/' + (path.endsWith('start') ? 'super-start' : 'super-confirm'), { method: 'POST', body: JSON.stringify({ uid: who.uid, email: who.email, body }) }));
    }
    // From the website (episode pages, the home page): anyone can send one; a signed-in member's
    // chat name is used, a visitor may give a name or none. It posts into the episode's room (or
    // Inner Circle Chat from the home page) and shows on that page's public list.
    if ((path === '/api/super/web-start' || path === '/api/super/web-confirm') && req.method === 'POST') {
      if (!okOrigin || !origin) return json({ error: 'origin not allowed' }, 403);
      let body = {}; try { body = await req.json(); } catch (e) { /* empty */ }
      const who = bearer(req) ? await verify(bearer(req), env) : null;
      const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
      return room.fetch(new Request('https://room/' + (path.endsWith('start') ? 'super-web-start' : 'super-confirm'), { method: 'POST', body: JSON.stringify({
        uid: who && who.entitled ? who.uid : '', email: who && who.entitled ? who.email : '', body, web: true, ip: req.headers.get('CF-Connecting-IP') || '' }) }));
    }
    if (path === '/api/super/list' && req.method === 'GET') {
      const page = String(url.searchParams.get('page') || '');
      if (!/^(home|ep:[a-z0-9-]{1,140})$/.test(page)) return json({ error: 'bad page' }, 400);
      const cache = caches.default, key = new Request('https://cache.local/super-list/' + page);
      let hit = await cache.match(key);
      if (!hit) {
        const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
        const r = await room.fetch(new Request('https://room/super-list', { method: 'POST', body: JSON.stringify({ page }) }));
        hit = new Response(await r.text(), { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30' } });
        if (r.ok) await cache.put(key, hit.clone());
      }
      return hit;
    }
    if (path === '/api/super/webhook' && req.method === 'POST') {
      const raw = await req.text();
      if (!env.STRIPE_WEBHOOK_SECRET || !(await stripeSigOk(raw, req.headers.get('Stripe-Signature') || '', env.STRIPE_WEBHOOK_SECRET))) return json({ error: 'bad signature' }, 400);
      let ev = null; try { ev = JSON.parse(raw); } catch (e) { return json({ error: 'bad body' }, 400); }
      const o = ev && ev.data && ev.data.object;
      if (ev.type === 'checkout.session.completed' && o && o.metadata && o.metadata.ivc === 'super') {
        const room = env.ROOM.get(env.ROOM.idFromName('lounge'));
        await room.fetch(new Request('https://room/super-confirm', { method: 'POST', body: JSON.stringify({ uid: o.metadata.uid || '', body: { sid: o.id }, hook: true }) }));
      }
      return json({ ok: true });
    }

    if (path === '/api/upload' && req.method === 'POST') {
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      const type = req.headers.get('Content-Type') || '';
      if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) return json({ error: 'images only (png, jpg, gif, webp)' }, 415);
      const len = Number(req.headers.get('Content-Length') || 0);
      if (len > MAX_IMAGE) return json({ error: 'image too large (8 MB max)' }, 413);
      const body = await req.arrayBuffer();
      if (body.byteLength > MAX_IMAGE) return json({ error: 'image too large (8 MB max)' }, 413);
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[type];
      const key = 'circle/' + crypto.randomUUID() + '.' + ext;
      await env.MEDIA.put(key, body, { httpMetadata: { contentType: type }, customMetadata: { uid: who.uid } });
      return json({ key });
    }

    // ---- members' video: upload in pieces, then a signed link to play it
    if (path.startsWith('/api/video/') && req.method === 'POST') {
      if (!okOrigin) return json({ error: 'origin not allowed' }, 403);
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return json({ error: 'not a member' }, 401);
      const op = path.slice('/api/video/'.length), q = url.searchParams;
      if (op === 'start') {
        const type = String(q.get('type') || ''), size = Number(q.get('size') || 0), ext = VIDEO_TYPES[type];
        if (!ext) return json({ error: 'That kind of video cannot be posted here.' }, 415);
        if (!(size > 0) || size > MAX_VIDEO) return json({ error: 'That video is too large to post.' }, 413);
        if (videoLimited(who.uid)) return json({ error: 'Easy there. A few minutes between that many videos, please.' }, 429);
        const key = 'circle/' + crypto.randomUUID() + '.' + ext;
        const up = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: ext === 'webm' ? 'video/webm' : 'video/mp4' }, customMetadata: { uid: who.uid } });
        return json({ key, id: up.uploadId, part: VIDEO_PART });
      }
      const key = String(q.get('key') || '');
      if (!VIDEO_KEY.test(key)) return json({ error: 'bad video' }, 400);
      if (op === 'link') {
        const exp = Date.now() + VIDEO_LINK_MS;
        return json({ url: url.origin + '/v/' + key + '?e=' + exp + '&s=' + (await videoSig(env, key, exp)), exp });
      }
      const id = String(q.get('id') || '');
      if (!id || id.length > 1024) return json({ error: 'bad upload' }, 400);
      const up = env.MEDIA.resumeMultipartUpload(key, id);
      if (op === 'part') {
        const n = Number(q.get('n'));
        if (!Number.isInteger(n) || n < 1 || n > Math.ceil(MAX_VIDEO / VIDEO_PART)) return json({ error: 'bad piece' }, 400);
        // the piece is passed straight through to storage as it arrives (never held whole in the Worker), so its size must be declared
        const len = Number(req.headers.get('Content-Length') || 0);
        if (!(len > 0) || !req.body) return json({ error: 'empty piece' }, 400);
        if (len > VIDEO_PART) return json({ error: 'piece too large' }, 413);
        try { const p = await up.uploadPart(n, req.body); return json({ n: p.partNumber, etag: p.etag }); }
        catch (e) { return json({ error: 'That piece did not save.' }, 409); }
      }
      if (op === 'done') {
        let body = {}; try { body = await req.json(); } catch (e) { /* empty */ }
        const parts = (Array.isArray(body.parts) ? body.parts : []).slice(0, Math.ceil(MAX_VIDEO / VIDEO_PART))
          .map(p => ({ partNumber: Number(p && p.n), etag: String((p && p.etag) || '') })).filter(p => Number.isInteger(p.partNumber) && p.partNumber > 0 && p.etag)
          .sort((a, b) => a.partNumber - b.partNumber);
        if (!parts.length) return json({ error: 'bad upload' }, 400);
        try {
          const obj = await up.complete(parts);
          if (obj.size > MAX_VIDEO) { await env.MEDIA.delete(key); return json({ error: 'That video is too large to post.' }, 413); }
          return json({ key, size: obj.size });
        } catch (e) {
          // it may have finished a moment ago and only the answer was lost on the way back
          const h = await env.MEDIA.head(key).catch(() => null);
          if (h && h.size <= MAX_VIDEO) return json({ key, size: h.size });
          return json({ error: 'The upload could not be finished.' }, 409);
        }
      }
      if (op === 'abort') { try { await up.abort(); } catch (e) { /* already gone */ } return json({ ok: true }); }
      return json({ error: 'not found' }, 404);
    }

    // a clip plays from its signed link; the player asks for it in pieces (so it starts at once and can skip around)
    if (path.startsWith('/v/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let key = ''; try { key = decodeURIComponent(path.slice(3)); } catch (e) { /* bad address */ }
      const exp = Number(url.searchParams.get('e') || 0), sig = url.searchParams.get('s') || '';
      if (!VIDEO_KEY.test(key) || !(exp > Date.now()) || exp > Date.now() + VIDEO_LINK_MS + 60000 || !sig || sig !== (await videoSig(env, key, exp))) return new Response('Members only', { status: 401 });
      const size = await videoSize(env, key);
      if (size < 0) return new Response('Not found', { status: 404 });
      const head = { 'Content-Type': key.endsWith('.webm') ? 'video/webm' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=43200', 'X-Content-Type-Options': 'nosniff' };
      if (url.searchParams.get('dl')) head['Content-Disposition'] = 'attachment; filename="inner-circle-video.' + key.split('.').pop() + '"';
      const range = byteRange(req.headers.get('Range'), size);
      if (range === 'bad') return new Response(null, { status: 416, headers: Object.assign(head, { 'Content-Range': 'bytes */' + size }) });
      if (range) Object.assign(head, { 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`, 'Content-Length': String(range.length) });
      else head['Content-Length'] = String(size);
      if (req.method === 'HEAD') return new Response(null, { status: range ? 206 : 200, headers: head });
      const obj = await env.MEDIA.get(key, range ? { range } : undefined);
      if (!obj) return new Response('Not found', { status: 404 });
      return new Response(obj.body, { status: range ? 206 : 200, headers: head });
    }

    if (path.startsWith('/media/') && req.method === 'GET') {
      const who = await verify(bearer(req), env);
      if (!who || !who.entitled) return new Response('Members only', { status: 401 });
      const key = decodeURIComponent(path.slice('/media/'.length));
      if (!/^circle\/[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(key)) return new Response('Not found', { status: 404 });
      const obj = await env.MEDIA.get(key);
      if (!obj) return new Response('Not found', { status: 404 });
      return new Response(obj.body, {
        headers: { 'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' },
      });
    }

    return new Response('Not found', { status: 404 });
  }
}

// ---------------------------------------------------------------- room

const UNDOABLE = ['delete', 'pin', 'unpin', 'mute', 'unmute', 'remove', 'restore', 'role', 'title_add', 'title_remove'];

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.rate = new Map();
    this.typingAt = new Map();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (
      uid TEXT PRIMARY KEY, email TEXT, source TEXT, name TEXT DEFAULT '', avatar TEXT DEFAULT '',
      bio TEXT DEFAULT '', sun TEXT DEFAULT '', moon TEXT DEFAULT '', rising TEXT DEFAULT '',
      interests TEXT DEFAULT '[]', favorites TEXT DEFAULT '[]', joined INTEGER DEFAULT 0,
      first_seen INTEGER, rules_ok INTEGER DEFAULT 0, profile_done INTEGER DEFAULT 0,
      role TEXT DEFAULT 'member', muted_until INTEGER DEFAULT 0, banned INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, text TEXT, image TEXT, reply_to INTEGER,
      created INTEGER, edited INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reactions (msg_id INTEGER, uid TEXT, kind TEXT, PRIMARY KEY (msg_id, uid, kind))`);
    try { this.sql.exec("ALTER TABLE members ADD COLUMN recent TEXT DEFAULT '[]'"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE members ADD COLUMN titles TEXT DEFAULT '[]'"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE members ADD COLUMN no_init INTEGER DEFAULT 0"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN kind TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN mentions TEXT DEFAULT '[]'"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN preview TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    try { this.sql.exec('ALTER TABLE members ADD COLUMN join_alerts INTEGER DEFAULT 1'); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE members ADD COLUMN bolt TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN room TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE members ADD COLUMN links TEXT DEFAULT '{}'"); } catch (e) { /* already there (2026-12-31, links on a profile) */ }
    // a saved or forwarded copy (2026-10-11): who first wrote it, where and when, kept as it was when saved
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN fwd TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    this.sql.exec('CREATE INDEX IF NOT EXISTS messages_room ON messages (room, id)');
    // per member per room: engaged (posted or reacted there) and the last message they have read
    // live rooms (2026-10-10): opened by the host before an episode exists (members watch the recording
    // together), then tied to the episode once its page is live; tying moves the whole conversation over
    this.sql.exec("CREATE TABLE IF NOT EXISTS rooms (key TEXT PRIMARY KEY, title TEXT, created INTEGER, created_by TEXT DEFAULT '', tied TEXT DEFAULT '', closed INTEGER DEFAULT 0)");
    // scheduled live rooms (2026-11-23): when the room goes live (0 = it went live when opened), and whether
    // members have been told it is live (rooms from before this default to told)
    try { this.sql.exec('ALTER TABLE rooms ADD COLUMN starts INTEGER DEFAULT 0'); } catch (e) { /* already there */ }
    try { this.sql.exec('ALTER TABLE rooms ADD COLUMN started INTEGER DEFAULT 1'); } catch (e) { /* already there */ }
    this.sql.exec('CREATE TABLE IF NOT EXISTS room_state (uid TEXT, room TEXT, engaged INTEGER DEFAULT 0, last_read INTEGER DEFAULT 0, PRIMARY KEY (uid, room)) WITHOUT ROWID');
    // a check every half hour for a newly released episode, whose room is announced in the main chat
    state.blockConcurrencyWhile(async () => { try { if (!(await state.storage.getAlarm())) await state.storage.setAlarm(Date.now() + 60 * 1000); } catch (e) { /* no alarms here */ } });
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN sup TEXT DEFAULT ''"); } catch (e) { /* already there (2026-11-09, Super Chat) */ }
    // photo albums (2026-11-14): up to 10 images in one message as JSON [{k, w, h}]; `image` keeps the first for older pages
    try { this.sql.exec("ALTER TABLE messages ADD COLUMN images TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS supers (sid TEXT PRIMARY KEY, uid TEXT, room TEXT, amount INTEGER, text TEXT,
      created INTEGER, status TEXT DEFAULT 'open', msg_id INTEGER DEFAULT 0)`);
    try { this.sql.exec("ALTER TABLE supers ADD COLUMN name TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE supers ADD COLUMN src TEXT DEFAULT ''"); } catch (e) { /* already there */ }
    this.sql.exec('CREATE TABLE IF NOT EXISTS link_previews (url TEXT PRIMARY KEY, data TEXT, fetched INTEGER)');
    // who has had a message on screen (only the count is ever shown, never the names)
    this.sql.exec('CREATE TABLE IF NOT EXISTS views (msg_id INTEGER, uid TEXT, PRIMARY KEY (msg_id, uid)) WITHOUT ROWID');
    for (const [oldKey, emoji] of Object.entries(OLD_REACTIONS)) {
      this.sql.exec('UPDATE OR IGNORE reactions SET kind = ? WHERE kind = ?', emoji, oldKey);
      this.sql.exec('DELETE FROM reactions WHERE kind = ?', oldKey);
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id INTEGER, uid TEXT, reason TEXT, created INTEGER, resolved INTEGER DEFAULT 0)`);
    // moderation history (host only), every entry undoable
    this.sql.exec(`CREATE TABLE IF NOT EXISTS modlog (id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER, actor TEXT DEFAULT '', action TEXT,
      target TEXT DEFAULT '', msg_id INTEGER DEFAULT 0, detail TEXT DEFAULT '{}', undone INTEGER DEFAULT 0, undone_at INTEGER DEFAULT 0, undone_by TEXT DEFAULT '')`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT, created INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS handoff (h TEXT PRIMARY KEY, token TEXT, created INTEGER)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS library (uid TEXT, ekey TEXT, saved INTEGER DEFAULT 0, saved_at INTEGER DEFAULT 0,
      note TEXT DEFAULT '', note_at INTEGER DEFAULT 0, PRIMARY KEY (uid, ekey)) WITHOUT ROWID`);
    try { this.sql.exec('ALTER TABLE library ADD COLUMN watched INTEGER DEFAULT 0'); } catch (e) { /* already there (2026-11-07, Mark as watched) */ }
    try { this.sql.exec('ALTER TABLE library ADD COLUMN watched_at INTEGER DEFAULT 0'); } catch (e) { /* already there */ }
    try { this.sql.exec("ALTER TABLE members ADD COLUMN notify TEXT DEFAULT 'all'"); } catch (e) { /* already there */ }
    try { this.sql.exec('ALTER TABLE members ADD COLUMN push_unread INTEGER DEFAULT 0'); } catch (e) { /* already there */ }
    if (!this.one("SELECT v FROM meta WHERE k = 'modlog_backfill'")) {
      // what happened before the history existed: deleted messages, removed and muted members
      const now = Date.now();
      for (const r of this.all('SELECT id, uid, created, pinned FROM messages WHERE deleted = 1 ORDER BY id')) {
        this.sql.exec("INSERT INTO modlog (created, actor, action, target, msg_id, detail) VALUES (?, '', 'delete', ?, ?, ?)", r.created, r.uid, r.id, JSON.stringify({ earlier: true }));
      }
      for (const m of this.all('SELECT uid FROM members WHERE banned = 1')) this.sql.exec("INSERT INTO modlog (created, actor, action, target, detail) VALUES (?, '', 'remove', ?, ?)", now, m.uid, JSON.stringify({ earlier: true }));
      for (const m of this.all('SELECT uid, muted_until FROM members WHERE muted_until > ?', now)) this.sql.exec("INSERT INTO modlog (created, actor, action, target, detail) VALUES (?, '', 'mute', ?, ?)", now, m.uid, JSON.stringify({ earlier: true, prev: 0 }));
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('modlog_backfill', '1')");
    }
  }

  async vapid() {
    const row = this.one("SELECT v FROM meta WHERE k = 'vapid'");
    if (row) return JSON.parse(row.v);
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const v = { pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('vapid', ?)", JSON.stringify(v));
    return v;
  }

  // members looking at the chat right now get it live; everyone else subscribed gets a push, by their setting
  async pushOut(m, author) {
    try {
      const key = m.room || '';
      if (isPrivate(key)) return; // Saved messages never notify anyone
      let roomTitle = 'Inner Circle', engagedHere = null;
      if (key) {
        engagedHere = new Set(this.all('SELECT uid FROM room_state WHERE room = ? AND engaged = 1', key).map(r => r.uid));
        roomTitle = trimTo(this.roomInfo(key, await this.eps()).title, 70);
      }
      const roomUrl = key ? '/app/#/chat?room=' + encodeURIComponent(key) : '/app/#/chat';
      const subs = this.all('SELECT s.*, m.notify, m.push_unread, m.role, m.join_alerts FROM push_subs s JOIN members m ON m.uid = s.uid WHERE s.uid != ? AND m.banned = 0 AND m.profile_done = 1', author.uid);
      if (!subs.length) return;
      const looking = new Set();
      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState !== 1) continue;
        const a = ws.deserializeAttachment();
        // looking = this screen showed the chat and spoke to us in the last minute (a phone that locked
        // or a page left open on an empty desk goes quiet or reports itself away, and gets the push)
        if (a && a.uid && a.ready && !a.away && (a.room || '') === key && a.act && Date.now() - a.act < LOOKING_MS) looking.add(a.uid);
      }
      const vapid = await this.vapid();
      const mentions = Array.isArray(m.mentions) ? m.mentions : [];
      const bumped = new Map();
      for (const s of subs) {
        if (looking.has(s.uid)) continue;
        const level = s.notify || 'all';
        const tagged = mentions.includes(s.uid);
        const isHostSup = m.sup && s.role === 'host';
        if (isHostSup) { /* a Super Chat always reaches the host (Chance, 2026-11-09) */ }
        else if (m.kind === 'join') {
          // a new member joining reaches the host only, whatever their level (Chance, 2026-10-08), unless they switched it off
          if (s.role !== 'host' || s.join_alerts === 0) continue;
        } else if (m.kind === 'room' || m.kind === 'live') {
          if (level !== 'all') continue; // a new episode room: everyone who hears about every message
        } else if (level === 'none' || (level === 'mentions' && !tagged)) continue;
        // an episode room only reaches members who have taken part there (Chance, 2026-10-08), or who are tagged
        else if (key && !tagged && !engagedHere.has(s.uid)) continue;
        if (!bumped.has(s.uid)) { this.sql.exec('UPDATE members SET push_unread = push_unread + 1 WHERE uid = ?', s.uid); bumped.set(s.uid, (s.push_unread || 0) + 1); }
        // Telegram style: the room as the title, "Name: message" as the text (the phone trims it to fit)
        const name = author.name || 'A member';
        const text = (m.text || '').replace(/\s+/g, ' ').trim();
        const body = m.kind === 'join' ? `${name} joined the chat` : m.sup ? `${name} sent a ${money(m.sup.a)} Super Chat${text ? ': ' + text : ''}`.slice(0, 600) : `${name}: ${m.image ? mediaWords(m) + (text ? ' ' : '') : ''}${text}`.slice(0, 600);
        const img = typeof author.avatar === 'string' && author.avatar.startsWith('img:') ? author.avatar.slice(4) : '';
        let title = m.kind === 'join' ? 'New member' : roomTitle, text2 = m.kind === 'join' ? `${name} just joined the Inner Circle` : body, url = roomUrl, av = img;
        if (m.kind === 'room') { const ri = this.roomInfo(m.text, await this.eps()); title = 'Inner Circle'; text2 = `New episode room: ${trimTo(ri.title, 140)}`; url = '/app/#/chat?room=' + encodeURIComponent(m.text); av = ''; }
        if (m.kind === 'live') { const ri = this.roomInfo(m.text, await this.eps()); title = 'Inner Circle'; text2 = ri.soon && !m.golive ? `Going live ${ctWhen(ri.starts)}: ${trimTo(ri.title, 140)}` : `Live now: ${trimTo(ri.title, 140)}`; url = '/app/#/chat?room=' + encodeURIComponent(m.text); av = ''; }
        const payload = JSON.stringify({ title, body: text2, tag: 'ivc-' + m.id, url, badge: bumped.get(s.uid), avatar: av });
        try {
          const r = await sendPush(s, payload, vapid);
          if (r.status === 404 || r.status === 410) this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
        } catch (e) { /* try again next message */ }
      }
    } catch (e) { /* pushes never break the chat */ }
  }

  // ---- link previews, kept a week (a failed look a few hours)
  cachedPreview(url) {
    const r = this.one('SELECT data, fetched FROM link_previews WHERE url = ?', url);
    if (!r) return undefined;
    const fresh = Date.now() - r.fetched < (r.data === 'null' ? 3 * 3600e3 : 7 * 86400e3);
    return fresh ? safeObj(r.data) : undefined;
  }
  async getPreview(url) {
    const c = this.cachedPreview(url);
    if (c !== undefined) return c;
    let p = null;
    try { p = await fetchPreview(url); } catch (e) { p = null; }
    this.sql.exec('INSERT OR REPLACE INTO link_previews (url, data, fetched) VALUES (?, ?, ?)', url, JSON.stringify(p), Date.now());
    return p;
  }
  async fillPreview(id, url) {
    const p = await this.getPreview(url);
    if (!p) return;
    const row = this.one('SELECT * FROM messages WHERE id = ?', id);
    if (!row || row.deleted || firstLink(row.text) !== url) return;
    this.sql.exec('UPDATE messages SET preview = ? WHERE id = ?', JSON.stringify(p), id);
    this.broadcast({ t: 'update', m: this.shape(this.one('SELECT * FROM messages WHERE id = ?', id)) });
  }

  // ---- episode rooms
  async eps(force) {
    if (!force && this.epx && Date.now() - this.epx.at < 10 * 60 * 1000) return this.epx;
    const base = this.env.DATA_URL || DATA_DEFAULT;
    try {
      const [a, b] = await Promise.all(['episodes-index.json', 'plus-index.json'].map(f => fetch(base + f).then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))));
      const free = new Map(), plus = new Map(), plusByFree = new Map();
      for (const e of a.episodes || []) if (e && e.slug) free.set(e.slug, e);
      for (const e of b.episodes || []) if (e && e.slug) { plus.set(e.slug, e); if (e.freeSlug) plusByFree.set(e.freeSlug, e); }
      if (free.size) this.epx = { at: Date.now(), free, plus, plusByFree, list: (a.episodes || []).filter(e => e && e.slug) };
    } catch (e) { /* keep what we had */ }
    if (!this.epx) this.epx = { at: Date.now() - 9 * 60 * 1000, free: new Map(), plus: new Map(), plusByFree: new Map(), list: [] };
    return this.epx;
  }
  // any room name a page sends, made canonical: the free slug for an episode that has one
  async roomKey(r, uid) {
    if (r === undefined || r === null || r === '' || r === 'main') return { key: '' };
    // Saved messages: a private room per member, only ever its owner's
    if (r === 'saved' || (typeof r === 'string' && r.startsWith('saved:'))) return uid && (r === 'saved' || r === savedKey(uid)) ? { key: savedKey(uid) } : null;
    if (typeof r === 'string' && /^live:[a-z0-9]{4,24}$/.test(r)) {
      const lr = this.one('SELECT * FROM rooms WHERE key = ?', r);
      if (!lr) return null;
      return { key: lr.tied || r }; // a tied live room now lives in its episode's room
    }
    const m = typeof r === 'string' && r.match(/^ep:([a-z0-9-]{1,140})$/);
    if (!m) return null;
    const x = await this.eps();
    let slug = m[1];
    if (!x.free.has(slug)) {
      const p = x.plus.get(slug);
      if (p && p.freeSlug && x.free.has(p.freeSlug)) slug = p.freeSlug;
      else if (!p && !this.one('SELECT 1 AS x FROM messages WHERE room = ? LIMIT 1', 'ep:' + slug)) return null;
    }
    return { key: 'ep:' + slug };
  }
  roomInfo(key, x) {
    if (!key) return { key: '', title: 'Inner Circle Chat' };
    if (isPrivate(key)) return { key, title: 'Saved messages', saved: true };
    if (key.startsWith('live:')) {
      const lr = this.one('SELECT * FROM rooms WHERE key = ?', key);
      if (lr && lr.tied) return this.roomInfo(lr.tied, x);
      const starts = lr ? (lr.starts || 0) : 0;
      return { key, title: lr ? lr.title : 'Live room', live: true, open: !!(lr && !lr.closed), slug: '', thumb: '', created: lr ? lr.created : 0, starts, soon: starts > Date.now() };
    }
    const slug = key.slice(3);
    const f = x.free.get(slug), p = x.plusByFree.get(slug) || x.plus.get(slug) || null;
    const e = f || p || {};
    return { key, slug, title: String(e.title || slug).replace(/\s*\(PLUS\)\s*$/i, ''), thumb: (f && f.thumb) || (p && p.thumb) || '',
      date: e.date || '', show: String((e.shows || [])[0] || ''), free: f ? slug : '', plus: p ? p.slug : '' };
  }
  newest(x) {
    return x.list.filter(e => !(e.shows || []).some(s => ROOM_SKIP_SHOWS.includes(s)))
      .slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, NEWEST_ROOMS);
  }
  markRead(uid, key) {
    this.sql.exec('INSERT OR IGNORE INTO room_state (uid, room) VALUES (?, ?)', uid, key);
    this.sql.exec('UPDATE room_state SET last_read = MAX(last_read, (SELECT COALESCE(MAX(id), 0) FROM messages WHERE room = ?)) WHERE uid = ? AND room = ?', key, uid, key);
  }
  // true when this made them a participant for the first time
  engage(uid, key) {
    if (!key) return false;
    const r = this.one('SELECT engaged FROM room_state WHERE uid = ? AND room = ?', uid, key);
    if (r && r.engaged) return false;
    this.sql.exec('INSERT OR IGNORE INTO room_state (uid, room) VALUES (?, ?)', uid, key);
    this.sql.exec('UPDATE room_state SET engaged = 1 WHERE uid = ? AND room = ?', uid, key);
    return true;
  }
  // everyone looking at this room right now has read it
  readersRead(key) {
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment();
      if (a && a.uid && a.ready && !a.away && (a.room || '') === key) this.markRead(a.uid, key);
    }
  }
  // a room's message total is only a display count, so it is kept a minute instead of recounted on every refresh
  roomTotal(key) {
    this.totals = this.totals || new Map();
    const c = this.totals.get(key);
    if (c && Date.now() - c.at < 60000) return c.n;
    const n = this.one("SELECT COUNT(*) AS n FROM messages WHERE room = ? AND deleted = 0 AND COALESCE(kind, '') = ''", key).n;
    this.totals.set(key, { n, at: Date.now() });
    return n;
  }
  async roomsFor(uid) {
    const x = await this.eps();
    const st = new Map(this.all('SELECT room, engaged, last_read FROM room_state WHERE uid = ?', uid).map(r => [r.room, r]));
    const newest = this.newest(x).map(e => 'ep:' + e.slug);
    const lastOf = key => this.one("SELECT * FROM messages WHERE room = ? AND deleted = 0 ORDER BY id DESC LIMIT 1", key);
    const ids = new Set();
    const one = key => {
      const s = st.get(key), last = lastOf(key);
      if (last && last.uid) ids.add(last.uid);
      return { ...this.roomInfo(key, x), opened: !!s, engaged: !!(s && s.engaged),
        unread: s ? this.one("SELECT COUNT(*) AS n FROM messages WHERE room = ? AND deleted = 0 AND id > ? AND uid != ? AND COALESCE(kind, '') != 'join'", key, s.last_read, uid).n : 0,
        total: this.roomTotal(key),
        last: last ? { id: last.id, uid: last.uid, text: (last.text || '').replace(/\s+/g, ' ').slice(0, 140), image: !!last.image, video: hasVideo(last.images), kind: last.kind || '', created: last.created } : null };
    };
    const mine = [...st.values()].filter(r => r.engaged && r.room && !isPrivate(r.room) && !newest.includes(r.room)).map(r => one(r.room))
      .sort((a, b) => ((b.last && b.last.id) || 0) - ((a.last && a.last.id) || 0));
    const liveKeys = this.all("SELECT key FROM rooms WHERE tied = '' AND closed = 0 ORDER BY created DESC LIMIT 5").map(r => r.key);
    const out = { t: 'rooms', main: one(''), saved: one(savedKey(uid)), live: liveKeys.map(one), newest: newest.map(one), mine: mine.filter(r => !liveKeys.includes(r.key)) };
    const people = {}; for (const id of ids) { const p = this.person(this.member(id)); if (p) people[id] = p; }
    out.people = people;
    return out;
  }
  // a newly released episode gets one notice in the main chat, with a way into its room
  async announceNew() {
    if (this.announcing) return; this.announcing = true;
    try {
      const x = await this.eps(true);
      if (!x.list.length) return;
      const row = this.one("SELECT v FROM meta WHERE k = 'announced'");
      const done = new Set(row ? safeArr(row.v) : []);
      if (!row) { for (const e of x.list) done.add(e.slug); } // first run: what is already out counts as announced
      else {
        for (const e of this.newest(x).reverse()) {
          if (done.has(e.slug)) continue;
          done.add(e.slug);
          const key = 'ep:' + e.slug;
          const untied = this.all("SELECT key FROM rooms WHERE tied = '' AND created > ?", Date.now() - 21 * 86400e3);
          if (untied.length === 1) this.tieRoom(untied[0].key, key, '');
          const ins = this.one("INSERT INTO messages (uid, text, image, reply_to, created, kind, room) VALUES ('', ?, '', NULL, ?, 'room', '') RETURNING *", key, Date.now());
          const m = this.shape(ins);
          this.broadcast({ t: 'msg', m, people: {}, roomInfo: this.roomInfo(key, x) });
          this.state.waitUntil(this.pushOut(m, { uid: '', name: '', avatar: '' }));
        }
      }
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('announced', ?)", JSON.stringify([...done].slice(-3000)));
      this.announcedAt = Date.now();
    } catch (e) { /* try again next time */ } finally { this.announcing = false; }
  }
  // move a live room's whole conversation into the episode's room; members inside follow it there
  tieRoom(live, epKey, actor) {
    const lr = this.one('SELECT * FROM rooms WHERE key = ?', live);
    if (!lr || lr.tied) return false;
    this.sql.exec('UPDATE messages SET room = ? WHERE room = ?', epKey, live);
    for (const r of this.all('SELECT * FROM room_state WHERE room = ?', live)) {
      this.sql.exec('INSERT OR IGNORE INTO room_state (uid, room) VALUES (?, ?)', r.uid, epKey);
      this.sql.exec('UPDATE room_state SET engaged = MAX(engaged, ?), last_read = MAX(last_read, ?) WHERE uid = ? AND room = ?', r.engaged, r.last_read, r.uid, epKey);
    }
    this.sql.exec('DELETE FROM room_state WHERE room = ?', live);
    this.sql.exec('UPDATE rooms SET tied = ?, closed = 1 WHERE key = ?', epKey, live);
    this.log(actor, 'room_tie', '', 0, { live, title: lr.title, to: epKey });
    const x = this.epx || { free: new Map(), plus: new Map(), plusByFree: new Map(), list: [] };
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.uid) continue;
      if (a.room === live) {
        ws.serializeAttachment(Object.assign({}, a, { room: epKey }));
        const msgs = this.page(epKey), pins = this.pins(epKey);
        this.send(ws, { t: 'roomload', room: this.roomInfo(epKey, x), messages: msgs, pins, people: this.peopleFor(msgs.concat(pins)), done: msgs.length < PAGE, moved: true });
      }
      this.send(ws, { t: 'roomsdirty' });
    }
    // the notice in the main chat now points at the episode
    for (const n of this.all("SELECT * FROM messages WHERE kind = 'live' AND text = ?", live)) this.broadcast({ t: 'update', m: this.shape(n) });
    this.presence();
    return true;
  }

  // a scheduled live room reaching its start time (2026-11-23): its notices in the main chat turn to Live now,
  // and members on "All messages" get a Live now push (it replaces the earlier "Going live" one on the phone)
  goLive(key) {
    const lr = this.one('SELECT * FROM rooms WHERE key = ?', key);
    if (!lr || lr.started) return;
    this.sql.exec('UPDATE rooms SET started = 1 WHERE key = ?', key);
    if (lr.tied || lr.closed) return;
    const notes = this.all("SELECT * FROM messages WHERE kind = 'live' AND text = ? AND deleted = 0 ORDER BY id", key);
    for (const n of notes) this.broadcast({ t: 'update', m: this.shape(n) });
    for (const s of this.state.getWebSockets()) this.send(s, { t: 'roomsdirty' });
    const by = this.member(lr.created_by) || { uid: '', name: '', avatar: '' };
    if (notes[0]) this.state.waitUntil(this.pushOut(Object.assign(this.shape(notes[0]), { golive: true }), by));
  }
  checkStarts() {
    try {
      for (const r of this.all('SELECT key FROM rooms WHERE started = 0 AND starts > 0 AND starts <= ?', Date.now() + 2000)) this.goLive(r.key);
    } catch (e) { /* never in the way of a sign-in or the alarm */ }
  }
  // the alarm runs every half hour, or sooner when a scheduled live room starts before then
  async wakeAt(t) {
    try { const cur = await this.state.storage.getAlarm(); if (!cur || t < cur) await this.state.storage.setAlarm(t); } catch (e) { /* ok */ }
  }
  async alarm() {
    this.checkStarts();
    await this.announceNew();
    let next = Date.now() + 30 * 60 * 1000;
    try {
      const up = this.one("SELECT MIN(starts) AS t FROM rooms WHERE started = 0 AND starts > 0 AND tied = '' AND closed = 0");
      if (up && up.t && up.t + 500 < next) next = Math.max(up.t + 500, Date.now() + 1000);
    } catch (e) { /* keep the half-hour */ }
    try { await this.state.storage.setAlarm(next); } catch (e) { /* ok */ }
  }
  where() {
    const w = {};
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment();
      if (a && a.uid && a.ready && !isPrivate(a.room || '')) w[a.uid] = a.room || '';
    }
    return w;
  }

  viewCount(id) { return this.one('SELECT COUNT(*) AS n FROM views WHERE msg_id = ?', id).n; }

  log(actor, action, target, msgId, detail) {
    this.sql.exec('INSERT INTO modlog (created, actor, action, target, msg_id, detail) VALUES (?, ?, ?, ?, ?, ?)', Date.now(), actor || '', action, target || '', msgId || 0, JSON.stringify(detail || {}));
  }

  kick(uid) {
    for (const s of this.state.getWebSockets()) {
      const a = s.deserializeAttachment();
      if (a && a.uid === uid) { this.send(s, { t: 'denied', why: 'removed' }); s.serializeAttachment(Object.assign({}, a, { ready: false })); try { s.close(4003, 'removed'); } catch (e) { /* closed */ } }
    }
    this.presence();
  }

  modlogFor() {
    const rows = this.all('SELECT * FROM modlog ORDER BY id DESC LIMIT 150');
    const ids = new Set();
    const entries = rows.map(r => {
      let detail = {}; try { detail = JSON.parse(r.detail || '{}'); } catch (e) { /* keep empty */ }
      if (r.actor) ids.add(r.actor); if (r.target) ids.add(r.target);
      let preview = null;
      if (r.msg_id) {
        const m = this.one('SELECT text, image, kind, deleted FROM messages WHERE id = ?', r.msg_id);
        if (m) preview = { text: (m.text || '').slice(0, 300), image: !!m.image, kind: m.kind || '' };
      }
      return { id: r.id, created: r.created, actor: r.actor, action: r.action, target: r.target, msg_id: r.msg_id, detail, preview,
        undone: !!r.undone, undone_at: r.undone_at, canUndo: !r.undone && UNDOABLE.includes(r.action) };
    });
    const people = {};
    for (const id of ids) { const p = this.person(this.member(id)); if (p) people[id] = p; }
    return { t: 'modlog', entries, people };
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/push-key') return json({ key: (await this.vapid()).pub });
    if (path === '/media-key') { // the key that signs video links, made once and kept here (only the Worker itself can ask)
      let row = this.one("SELECT v FROM meta WHERE k = 'media_key'");
      if (!row) { this.sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('media_key', ?)", b64u(crypto.getRandomValues(new Uint8Array(32)))); row = this.one("SELECT v FROM meta WHERE k = 'media_key'"); }
      return json({ key: row.v });
    }
    if (path === '/handoff-put' || path === '/handoff-get') {
      const { h, token } = await req.json(); const now = Date.now();
      this.sql.exec('DELETE FROM handoff WHERE created < ?', now - 15 * 60 * 1000);
      if (path === '/handoff-put') { this.sql.exec('INSERT OR REPLACE INTO handoff (h, token, created) VALUES (?, ?, ?)', h, token, now); return json({ ok: true }); }
      const row = this.one('SELECT token FROM handoff WHERE h = ?', h);
      if (!row) return json({ waiting: true });
      this.sql.exec('DELETE FROM handoff WHERE h = ?', h); // one time only
      return json({ token: row.token });
    }
    if (path === '/super-start') return this.superStart(await req.json());
    if (path === '/super-confirm') return this.superConfirm(await req.json());
    if (path === '/super-web-start') return this.superStart(await req.json());
    if (path === '/super-list') return this.superList(await req.json());
    if (path === '/profile-get' || path === '/profile-set') {
      const { uid, body } = await req.json();
      const me = this.member(uid);
      // Only someone who has joined the chat (and not been removed) has a profile here.
      if (!me || me.banned || !me.profile_done) return json({ joined: false, signs: SIGNS, symbols: SYMBOLS });
      if (path === '/profile-set') {
        // Favorites are picked in the chat; the account page leaves them as they are unless it sends them.
        const msg = { ...body, favorites: Array.isArray(body && body.favorites) ? body.favorites : safeArr(me.favorites) };
        const bad = this.saveProfile(me, msg, Date.now());
        if (bad) return json({ error: bad }, 400);
        this.broadcast({ t: 'person', p: this.person(this.member(uid)) });
        for (const ws of this.state.getWebSockets()) { const a = ws.deserializeAttachment() || {}; if (a.uid === uid) this.send(ws, { t: 'me', me: this.meFor(uid) }); }
      }
      const m = this.meFor(uid);
      return json({ joined: true, signs: SIGNS, symbols: SYMBOLS, profile: { name: m.name, avatar: m.avatar, bio: m.bio, sun: m.sun, moon: m.moon, rising: m.rising, interests: m.interests, favorites: m.favorites, links: m.links, joined: m.joined, initiator: m.initiator } });
    }
    if (path === '/lib-get' || path === '/lib-set') {
      const { uid, body } = await req.json(); const now = Date.now();
      if (path === '/lib-set') {
        const k = String(body && body.key || '');
        if (!/^[eps]:[a-z0-9-]{1,140}$/.test(k)) return json({ error: 'bad episode' }, 400); // e: free episode, p: Plus+ episode, s: episode song (2026-10-18)
        const cur = this.one('SELECT * FROM library WHERE uid = ? AND ekey = ?', uid, k);
        if (!cur && this.one('SELECT COUNT(*) AS n FROM library WHERE uid = ?', uid).n >= 3000) return json({ error: 'library full' }, 400);
        const saved = 'saved' in body ? (body.saved ? 1 : 0) : (cur ? cur.saved : 0);
        const savedAt = 'saved' in body ? (body.saved ? (cur && cur.saved ? cur.saved_at : now) : 0) : (cur ? cur.saved_at : 0);
        const note = 'note' in body ? String(body.note || '').slice(0, 10000) : (cur ? cur.note : '');
        const noteAt = 'note' in body ? now : (cur ? cur.note_at : 0);
        const watched = 'watched' in body ? (body.watched ? 1 : 0) : (cur ? cur.watched || 0 : 0);
        const watchedAt = 'watched' in body ? (body.watched ? (cur && cur.watched ? cur.watched_at : now) : 0) : (cur ? cur.watched_at || 0 : 0);
        if (!saved && !note && !watched) this.sql.exec('DELETE FROM library WHERE uid = ? AND ekey = ?', uid, k);
        else this.sql.exec('INSERT OR REPLACE INTO library (uid, ekey, saved, saved_at, note, note_at, watched, watched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', uid, k, saved, savedAt, note, noteAt, watched, watchedAt);
        return json({ ok: true, item: { key: k, saved: !!saved, savedAt, note, noteAt, watched: !!watched, watchedAt } });
      }
      const items = this.all('SELECT * FROM library WHERE uid = ?', uid).map(r => ({ key: r.ekey, saved: !!r.saved, savedAt: r.saved_at, note: r.note, noteAt: r.note_at, watched: !!r.watched, watchedAt: r.watched_at || 0 }));
      // Saved messages, newest first, for the app's Library tab (2026-10-11)
      const msgs = this.shapeAll(this.all("SELECT * FROM messages WHERE room = ? AND deleted = 0 AND COALESCE(kind, '') = '' ORDER BY id DESC LIMIT 500", savedKey(uid)));
      const people = {};
      for (const m of msgs) for (const id of [m.uid, m.fwd && m.fwd.uid]) if (id && !people[id]) { const p = this.member(id); if (p) people[id] = { name: p.name || 'Member', avatar: p.avatar || '' }; }
      return json({ items, messages: msgs.map(m => ({ id: m.id, uid: m.uid, text: m.text, image: m.image, images: m.images, created: m.created, fwd: m.fwd, preview: m.preview })), people, room: savedKey(uid) });
    }
    if (path === '/subscribe' || path === '/unsubscribe' || path === '/test' || path === '/unfurl') {
      const { uid, body } = await req.json();
      const me = this.member(uid);
      if (!me || me.banned) return json({ error: 'not in the Circle' }, 403);
      if (path === '/unfurl') {
        const link = firstLink(String(body && body.url || ''));
        return json({ url: link, preview: link ? await this.getPreview(link) : null });
      }
      if (path === '/subscribe') {
        const s = body && body.sub;
        if (!s || typeof s.endpoint !== 'string' || !(/^https:\/\//.test(s.endpoint) || (this.env.DEV_AUTH === '1' && /^http:\/\/127\.0\.0\.1:/.test(s.endpoint))) || !s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: 'bad subscription' }, 400);
        this.sql.exec('INSERT OR REPLACE INTO push_subs (endpoint, uid, p256dh, auth, created) VALUES (?, ?, ?, ?, ?)', s.endpoint, uid, String(s.keys.p256dh), String(s.keys.auth), Date.now());
        if (['all', 'mentions', 'none'].includes(body.level)) this.sql.exec('UPDATE members SET notify = ? WHERE uid = ?', body.level, uid);
        return json({ ok: true });
      }
      if (path === '/unsubscribe') { this.sql.exec('DELETE FROM push_subs WHERE endpoint = ? AND uid = ?', String(body && body.endpoint || ''), uid); return json({ ok: true }); }
      const subs = this.all('SELECT * FROM push_subs WHERE uid = ?', uid);
      const vapid = await this.vapid();
      const results = [];
      for (const s of subs) {
        try { const r = await sendPush(s, JSON.stringify({ title: 'Inner Circle', body: `${me.name || 'InnerVerse'}: Notifications are working.`, tag: 'ivc-test', url: '/app/#/chat', avatar: typeof me.avatar === 'string' && me.avatar.startsWith('img:') ? me.avatar.slice(4) : '' }), vapid); results.push(r.status); if (r.status === 404 || r.status === 410) this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint); }
        catch (e) { results.push(String(e).slice(0, 80)); }
      }
      return json({ sent: subs.length, results });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ uid: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- helpers

  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* closed */ } }

  broadcast(obj, exceptWs) {
    const s = JSON.stringify(obj);
    const room = obj && obj.m ? obj.m.room : obj && typeof obj.room === 'string' ? obj.room : '';
    const owner = isPrivate(room || '') ? ownerOf(room) : '';
    for (const ws of this.state.getWebSockets()) {
      if (ws === exceptWs) continue;
      const a = ws.deserializeAttachment();
      if (a && a.uid && (!owner || a.uid === owner)) { try { ws.send(s); } catch (e) { /* closed */ } }
    }
  }
  // a private room's messages are for its owner only
  canSee(row, uid) { return !!row && (!isPrivate(row.room || '') || ownerOf(row.room) === uid); }

  one(q, ...args) { const r = this.sql.exec(q, ...args).toArray(); return r[0] || null; }
  all(q, ...args) { return this.sql.exec(q, ...args).toArray(); }

  member(uid) { return this.one('SELECT * FROM members WHERE uid = ?', uid); }

  person(m) {
    if (!m) return null;
    return {
      uid: m.uid, name: m.name, avatar: m.avatar, bio: m.bio, sun: m.sun, moon: m.moon, rising: m.rising,
      interests: safeArr(m.interests), favorites: safeArr(m.favorites), joined: m.joined, role: m.role,
      initiator: !!(m.joined && m.joined < INITIATOR_CUTOFF) && !m.no_init, titles: safeArr(m.titles), muted: m.muted_until > Date.now(), bolt: m.bolt || '', links: safeObj(m.links),
    };
  }

  online(skip) {
    const seen = new Set();
    for (const ws of this.state.getWebSockets()) {
      if (ws === skip || ws.readyState !== 1) continue;
      const a = ws.deserializeAttachment();
      if (a && a.uid && a.ready) seen.add(a.uid);
    }
    return [...seen];
  }

  presence(skip) { const w = this.where(); if (skip) { const a = skip.deserializeAttachment(); if (a && a.uid && !this.online(skip).includes(a.uid)) delete w[a.uid]; } this.broadcast({ t: 'presence', online: this.online(skip), where: w }); }

  // shape() for many rows at once: the reactions, quoted messages, reply counts and seen counts
  // are fetched in a few batched reads instead of several reads per message
  shapeAll(rows) {
    rows = (rows || []).filter(Boolean);
    const ctx = { reacts: new Map(), parents: new Map(), replies: new Map(), views: new Map() };
    const ids = rows.map(r => r.id), parentIds = [...new Set(rows.map(r => r.reply_to).filter(Boolean))];
    const inList = n => new Array(n).fill('?').join(',');
    for (let i = 0; i < ids.length; i += 80) {
      const c = ids.slice(i, i + 80), q = inList(c.length);
      for (const r of this.all(`SELECT msg_id, uid, kind FROM reactions WHERE msg_id IN (${q})`, ...c)) {
        const o = ctx.reacts.get(r.msg_id) || {}; (o[r.kind] = o[r.kind] || []).push(r.uid); ctx.reacts.set(r.msg_id, o);
      }
      for (const r of this.all(`SELECT reply_to, COUNT(*) AS n FROM messages WHERE reply_to IN (${q}) AND deleted = 0 GROUP BY reply_to`, ...c)) ctx.replies.set(r.reply_to, r.n);
      for (const r of this.all(`SELECT msg_id, COUNT(*) AS n FROM views WHERE msg_id IN (${q}) GROUP BY msg_id`, ...c)) ctx.views.set(r.msg_id, r.n);
    }
    for (let i = 0; i < parentIds.length; i += 80) {
      const c = parentIds.slice(i, i + 80);
      for (const p of this.all(`SELECT id, uid, text, image, images, deleted, kind FROM messages WHERE id IN (${inList(c.length)})`, ...c)) ctx.parents.set(p.id, p);
    }
    return rows.map(r => this.shape(r, ctx));
  }

  shape(row, ctx) {
    if (!row) return null;
    let reacts = {};
    if (ctx) reacts = ctx.reacts.get(row.id) || {};
    else for (const r of this.all('SELECT uid, kind FROM reactions WHERE msg_id = ?', row.id)) {
      (reacts[r.kind] = reacts[r.kind] || []).push(r.uid);
    }
    let reply = null;
    if (row.reply_to) {
      const p = ctx ? ctx.parents.get(row.reply_to) : this.one('SELECT id, uid, text, image, images, deleted, kind FROM messages WHERE id = ?', row.reply_to);
      if (p) reply = { id: p.id, uid: p.uid, text: p.deleted ? '' : (p.text || '').slice(0, 200), image: !p.deleted && !!p.image, video: !p.deleted && hasVideo(p.images), deleted: !!p.deleted, kind: p.kind || '' };
    }
    return {
      id: row.id, uid: row.uid, text: row.deleted ? '' : row.text, image: row.deleted ? '' : row.image,
      reply, created: row.created, edited: !!row.edited, deleted: !!row.deleted, pinned: !!row.pinned, reacts,
      replies: ctx ? (ctx.replies.get(row.id) || 0) : this.one('SELECT COUNT(*) AS n FROM messages WHERE reply_to = ? AND deleted = 0', row.id).n,
      kind: row.kind || '', mentions: safeArr(row.mentions),
      preview: row.deleted ? null : safeObj(row.preview),
      views: ctx ? (ctx.views.get(row.id) || 0) : this.viewCount(row.id),
      room: row.room || '',
      fwd: row.fwd ? safeObj(row.fwd) : null,
      sup: row.sup ? safeObj(row.sup) : null,
      images: !row.deleted && row.images ? safeArr(row.images) : null,
      info: (row.kind === 'room' && this.epx) || row.kind === 'live' ? this.roomInfo(row.text, this.epx || { free: new Map(), plus: new Map(), plusByFree: new Map(), list: [] }) : undefined,
    };
  }

  // a room opened at the reader's place: up to 100 unseen messages after last_read plus 20 before it
  // (a room opened for the first time counts as read up to now). Returns the place it opened at.
  openAt(uid, room) {
    room = room || '';
    let st = this.one('SELECT last_read FROM room_state WHERE uid = ? AND room = ?', uid, room);
    if (!st) { this.markRead(uid, room); st = this.one('SELECT last_read FROM room_state WHERE uid = ? AND room = ?', uid, room); }
    let lr = st.last_read || 0;
    const n = this.one('SELECT COUNT(*) AS n FROM messages WHERE room = ? AND deleted = 0 AND id > ?', room, lr).n;
    if (!n) { const msgs = this.page(room); return { messages: msgs, lastRead: lr, done: msgs.length < PAGE }; }
    if (n > 100) {
      const cut = this.one('SELECT id FROM messages WHERE room = ? AND deleted = 0 ORDER BY id DESC LIMIT 1 OFFSET 100', room);
      if (cut) { lr = Math.max(lr, cut.id); this.sql.exec('UPDATE room_state SET last_read = MAX(last_read, ?) WHERE uid = ? AND room = ?', lr, uid, room); }
    }
    const after = this.all('SELECT * FROM messages WHERE room = ? AND deleted = 0 AND id > ? ORDER BY id LIMIT 100', room, lr);
    const before = this.all('SELECT * FROM messages WHERE room = ? AND deleted = 0 AND id <= ? ORDER BY id DESC LIMIT 20', room, lr).reverse();
    return { messages: this.shapeAll(before.concat(after)), lastRead: lr, done: before.length < 20 };
  }

  page(room, before) {
    room = room || '';
    const rows = before
      ? this.all('SELECT * FROM messages WHERE room = ? AND id < ? AND deleted = 0 ORDER BY id DESC LIMIT ?', room, before, PAGE)
      : this.all('SELECT * FROM messages WHERE room = ? AND deleted = 0 ORDER BY id DESC LIMIT ?', room, PAGE);
    return this.shapeAll(rows.reverse());
  }

  pins(room) {
    return this.shapeAll(this.all('SELECT * FROM messages WHERE room = ? AND pinned = 1 AND deleted = 0 ORDER BY id DESC LIMIT 10', room || ''));
  }

  peopleFor(msgs, extra) {
    const ids = new Set(extra || []);
    for (const m of msgs) { ids.add(m.uid); if (m.reply) ids.add(m.reply.uid); if (m.fwd && m.fwd.uid) ids.add(m.fwd.uid); for (const u of (m.mentions || [])) ids.add(u); }
    const out = {};
    for (const id of ids) { const p = this.person(this.member(id)); if (p) out[id] = p; }
    return out;
  }

  isMod(m) { return m && (m.role === 'host' || m.role === 'mod'); }

  limited(uid) {
    const now = Date.now();
    const list = (this.rate.get(uid) || []).filter(t => now - t < 10000);
    if (list.length >= 6) { this.rate.set(uid, list); return true; }
    list.push(now); this.rate.set(uid, list); return false;
  }

  // ---- socket events

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    const att = ws.deserializeAttachment() || {};

    if (!att.uid) {
      if (msg.t !== 'hello') return ws.close(4001, 'say hello first');
      const who = await verify(msg.token, this.env);
      if (!who) { this.send(ws, { t: 'denied', why: 'signed-out' }); return ws.close(4003, 'signed out'); }
      if (!who.entitled) { this.send(ws, { t: 'denied', why: 'not-member' }); return ws.close(4003, 'not a member'); }
      let m = this.member(who.uid);
      const now = Date.now();
      const hosts = String(this.env.HOST_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
      if (!m) {
        this.sql.exec('INSERT INTO members (uid, email, source, name, first_seen) VALUES (?, ?, ?, ?, ?)', who.uid, who.email, who.source, (who.name || '').split(' ')[0].slice(0, 40), now);
      } else {
        this.sql.exec('UPDATE members SET email = ?, source = ? WHERE uid = ?', who.email, who.source, who.uid);
      }
      // Roles follow the email, so they are only given on a Plus+ sign-in, where the email is confirmed by the
      // emailed link or code: Memberful's, or (source 'email', after the switch off Memberful, 2026-12) our own
      // innerverse-members sign-in, which proves the email before any sign-in. A Patreon sign-in reports an
      // email the patron typed, so it never carries a role (2026-11-10).
      const trusted = who.source === 'memberful' || who.source === 'email';
      if (trusted && hosts.includes(who.email)) this.sql.exec("UPDATE members SET role = 'host' WHERE uid = ?", who.uid);
      // The Host identity cannot be entered through any other door.
      if (!trusted && (hosts.includes(who.email) || (m && m.role === 'host'))) { this.send(ws, { t: 'denied', why: 'signed-out' }); return ws.close(4003, 'signed out'); }
      // people named in MOD_EMAILS become moderators on login (take them off the list to revoke for good)
      const mods = String(this.env.MOD_EMAILS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
      if (trusted && mods.includes(who.email) && !hosts.includes(who.email)) this.sql.exec("UPDATE members SET role = 'mod' WHERE uid = ? AND role = 'member'", who.uid);
      m = this.member(who.uid);
      if (m.banned) { this.send(ws, { t: 'denied', why: 'removed' }); return ws.close(4003, 'removed'); }
      const rk = (msg.room ? await this.roomKey(msg.room, who.uid) : null) || { key: '' };
      ws.serializeAttachment({ uid: who.uid, ready: !!(m.rules_ok && m.profile_done), room: rk.key, act: Date.now() });
      this.sql.exec('UPDATE members SET push_unread = 0 WHERE uid = ?', who.uid);
      // the main chat counts as read up to now the first time a member is seen after rooms began
      if (!this.one("SELECT 1 AS x FROM room_state WHERE uid = ? AND room = ''", who.uid)) this.markRead(who.uid, '');
      if (!this.epx) await this.eps(); // episode names for room notices
      const at = this.openAt(who.uid, rk.key);
      const msgs = at.messages;
      const pins = this.pins(rk.key);
      if (!this.announcedAt || Date.now() - this.announcedAt > 10 * 60 * 1000) { this.announcedAt = Date.now(); this.state.waitUntil(this.announceNew()); }
      this.checkStarts();
      this.send(ws, {
        t: 'init', me: this.meFor(who.uid), room: rk.key ? this.roomInfo(rk.key, await this.eps()) : this.roomInfo(''), roomfail: !!msg.room && msg.room !== 'main' && !rk.key,
        messages: msgs, lastRead: at.lastRead, done: at.done, pins, online: this.online(), where: this.where(),
        supers: this.supersFor(rk.key), superOn: this.superOn(),
        people: this.peopleFor(msgs.concat(pins, this.supersFor(rk.key)), this.online()),
        signs: SIGNS, symbols: SYMBOLS, reactions: REACTIONS,
      });
      if (m.rules_ok && m.profile_done) this.presence();
      return;
    }

    const me = this.member(att.uid);
    if (!me || me.banned) return ws.close(4003, 'removed');
    const now = Date.now();
    // when this screen last spoke (every page pings at least every 25 seconds while it is awake)
    if (!att.act || now - att.act > 10000) { att.act = now; ws.serializeAttachment(Object.assign({}, ws.deserializeAttachment() || att, { act: now })); }

    switch (msg.t) {
      case 'rules_ok': {
        this.sql.exec('UPDATE members SET rules_ok = 1 WHERE uid = ?', me.uid);
        return this.send(ws, { t: 'me', me: this.meFor(me.uid) });
      }

      case 'profile': {
        const bad = this.saveProfile(me, msg, now);
        if (bad) return this.send(ws, { t: 'error', what: 'profile', text: bad });
        const wasReady = att.ready;
        ws.serializeAttachment({ ...att, ready: !!me.rules_ok });
        this.send(ws, { t: 'me', me: this.meFor(me.uid) });
        this.broadcast({ t: 'person', p: this.person(this.member(me.uid)) });
        if (!wasReady) this.presence();
        // first profile save: tell the room they joined, under the name they chose
        if (!me.profile_done) {
          const row = this.one("INSERT INTO messages (uid, text, image, reply_to, created, kind) VALUES (?, '', '', NULL, ?, 'join') RETURNING *", me.uid, now);
          const m = this.shape(row);
          this.broadcast({ t: 'msg', m, people: this.peopleFor([m]) });
          this.state.waitUntil(this.pushOut(m, this.member(me.uid)));
        }
        return;
      }

      case 'send': {
        if (!me.profile_done || !me.rules_ok) return;
        const toSaved = msg.room === 'saved' || (typeof msg.room === 'string' && msg.room === savedKey(me.uid)) || (!('room' in msg) && isPrivate(att.room || ''));
        if (me.muted_until > now && !toSaved) return this.send(ws, { t: 'error', what: 'send', text: 'You are muted for now. Try again later.' });
        if (!toSaved && this.limited(me.uid)) return this.send(ws, { t: 'error', what: 'send', text: 'Easy there. A few seconds between messages, please.' });
        const text = clean(msg.text, MAX_TEXT, true);
        const album = albumFrom(msg.images);
        const image = album.length ? album[0].k : typeof msg.image === 'string' && MEDIA_KEY.test(msg.image) ? msg.image : '';
        if (!text && !image) return;
        // the room the message was written in (a message waiting to send keeps its room)
        const rk = 'room' in msg ? await this.roomKey(msg.room, me.uid) : { key: att.room || '' };
        if (!rk) return this.send(ws, { t: 'error', what: 'send', text: 'That room is not open.' , cid: clean(msg.cid, 40) });
        const room = rk.key;
        let reply = null;
        if (Number.isInteger(msg.reply_to)) {
          const p = this.one('SELECT id FROM messages WHERE id = ? AND room = ?', msg.reply_to, room);
          if (p) reply = p.id;
        }
        const mentions = isPrivate(room) ? [] : this.mentionsFrom(msg.mentions, me.uid);
        // a link gets its preview card (left off if the sender closed it); fetched now if not seen before
        const link = msg.nopreview || image ? '' : firstLink(text);
        const cached = link ? this.cachedPreview(link) : undefined;
        const row = this.one('INSERT INTO messages (uid, text, image, reply_to, created, mentions, preview, room, images) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *', me.uid, text, image, reply, now, JSON.stringify(mentions), cached ? JSON.stringify(cached) : '', room, album.length ? JSON.stringify(album) : '');
        if (link && cached === undefined) this.state.waitUntil(this.fillPreview(row.id, link));
        const m = this.shape(row);
        const first = this.engage(me.uid, room);
        this.broadcast({ t: 'msg', m, cid: clean(msg.cid, 40), people: this.peopleFor([m]) });
        if (first) this.toUser(me.uid, await this.roomsFor(me.uid));
        this.state.waitUntil(this.pushOut(m, this.member(me.uid)));
        if (reply) this.broadcast({ t: 'update', m: this.shape(this.one('SELECT * FROM messages WHERE id = ?', reply)) });
        return;
      }

      case 'react': {
        if (!me.profile_done || !isEmoji(msg.kind) || !Number.isInteger(msg.id)) return;
        if (!this.canSee(this.one('SELECT room FROM messages WHERE id = ?', msg.id), me.uid)) return;
        if (!this.one('SELECT 1 AS x FROM reactions WHERE msg_id = ? AND kind = ?', msg.id, msg.kind)
          && this.one('SELECT COUNT(DISTINCT kind) AS n FROM reactions WHERE msg_id = ?', msg.id).n >= 20) return;
        const exists = this.one('SELECT 1 AS x FROM reactions WHERE msg_id = ? AND uid = ? AND kind = ?', msg.id, me.uid, msg.kind);
        if (exists) this.sql.exec('DELETE FROM reactions WHERE msg_id = ? AND uid = ? AND kind = ?', msg.id, me.uid, msg.kind);
        else { this.sql.exec('INSERT INTO reactions (msg_id, uid, kind) VALUES (?, ?, ?)', msg.id, me.uid, msg.kind); this.useEmoji(me.uid, msg.kind); this.send(ws, { t: 'me', me: this.meFor(me.uid) }); }
        const row = this.one('SELECT * FROM messages WHERE id = ?', msg.id);
        if (row) this.broadcast({ t: 'update', m: this.shape(row) });
        if (row && !exists && this.engage(me.uid, row.room || '')) this.toUser(me.uid, await this.roomsFor(me.uid));
        return;
      }

      case 'delete': {
        const row = this.one('SELECT * FROM messages WHERE id = ?', msg.id);
        if (!row) return;
        if (!this.canSee(row, me.uid)) return;
        if (row.uid !== me.uid && !this.isMod(me)) return;
        if (row.deleted) return;
        if (!isPrivate(row.room || '')) this.log(me.uid, 'delete', row.uid, row.id, { self: row.uid === me.uid, pinned: !!row.pinned, reacts: this.all('SELECT uid, kind FROM reactions WHERE msg_id = ?', row.id) });
        this.sql.exec('UPDATE messages SET deleted = 1, pinned = 0 WHERE id = ?', row.id);
        this.sql.exec('DELETE FROM reactions WHERE msg_id = ?', row.id);
        this.broadcast({ t: 'update', m: this.shape(this.one('SELECT * FROM messages WHERE id = ?', row.id)) });
        if (row.reply_to) { const parent = this.one('SELECT * FROM messages WHERE id = ?', row.reply_to); if (parent) this.broadcast({ t: 'update', m: this.shape(parent) }); }
        return this.broadcast({ t: 'pins', room: row.room || '', pins: this.pins(row.room) });
      }

      case 'pin': {
        // Pinning follows the room the MESSAGE is in, not the room this screen is in (2026-11-10): a member may
        // pin inside their own Saved messages only; everywhere else it takes a moderator, and it is logged.
        const prow = this.one('SELECT room FROM messages WHERE id = ?', msg.id);
        if (!this.canSee(prow, me.uid)) return;
        const ownSaved = isPrivate(prow.room || ''); // canSee has already shown it is this member's own
        if (!this.isMod(me) && !ownSaved) return;
        if (!ownSaved) { const pr = this.one('SELECT uid, pinned FROM messages WHERE id = ? AND deleted = 0', msg.id); if (pr && !!pr.pinned !== !!msg.on) this.log(me.uid, msg.on ? 'pin' : 'unpin', pr.uid, msg.id, {}); }
        this.sql.exec('UPDATE messages SET pinned = ? WHERE id = ? AND deleted = 0', msg.on ? 1 : 0, msg.id);
        const row = this.one('SELECT * FROM messages WHERE id = ?', msg.id);
        if (!row) return;
        this.broadcast({ t: 'update', m: this.shape(row) });
        const pins = this.pins(row.room);
        return this.broadcast({ t: 'pins', room: row.room || '', pins, people: this.peopleFor(pins) });
      }

      case 'mute': {
        if (!this.isMod(me)) return;
        const target = this.member(msg.uid);
        if (!target || target.role === 'host') return;
        const hours = msg.hours === 0 ? 0 : Math.min(Math.max(Number(msg.hours) || 24, 0), 24 * 30);
        this.log(me.uid, hours ? 'mute' : 'unmute', target.uid, 0, { hours, prev: target.muted_until || 0 });
        this.sql.exec('UPDATE members SET muted_until = ? WHERE uid = ?', hours ? now + hours * 3600000 : 0, target.uid);
        this.broadcast({ t: 'person', p: this.person(this.member(target.uid)) });
        return this.send(ws, { t: 'notice', text: hours ? `${target.name || 'Member'} is muted for ${hours} hours.` : `${target.name || 'Member'} can post again.` });
      }

      case 'remove': {
        if (!this.isMod(me)) return;
        const target = this.member(msg.uid);
        if (!target || target.role === 'host' || (target.role === 'mod' && me.role !== 'host')) return;
        this.log(me.uid, msg.undo ? 'restore' : 'remove', target.uid, 0, {});
        this.sql.exec('UPDATE members SET banned = ? WHERE uid = ?', msg.undo ? 0 : 1, target.uid);
        if (!msg.undo) this.kick(target.uid);
        return this.send(ws, { t: 'notice', text: msg.undo ? 'Member restored.' : `${target.name || 'Member'} was removed from the Inner Circle.` });
      }

      case 'title': {
        // host only: give or take away a title (Initiator included)
        if (me.role !== 'host') return;
        const target = this.member(msg.uid);
        if (!target) return;
        const eligible = !!(target.joined && target.joined < INITIATOR_CUTOFF);
        let titles = safeArr(target.titles);
        if (typeof msg.add === 'string') {
          const t = clean(msg.add, 32);
          if (!t) return;
          if (t.toLowerCase() === 'initiator' && eligible) { this.sql.exec('UPDATE members SET no_init = 0 WHERE uid = ?', target.uid); this.log(me.uid, 'title_add', target.uid, 0, { title: 'Initiator' }); }
          else if (!titles.some(x => x.toLowerCase() === t.toLowerCase())) {
            if (titles.length >= 5) return this.send(ws, { t: 'error', text: 'Five titles at most.' });
            titles.push(t);
            this.log(me.uid, 'title_add', target.uid, 0, { title: t });
          }
        }
        if (typeof msg.remove === 'string') {
          const t = msg.remove.toLowerCase();
          const had = titles.find(x => x.toLowerCase() === t);
          if (t === 'initiator' && eligible) { this.sql.exec('UPDATE members SET no_init = 1 WHERE uid = ?', target.uid); this.log(me.uid, 'title_remove', target.uid, 0, { title: 'Initiator' }); }
          else if (had) this.log(me.uid, 'title_remove', target.uid, 0, { title: had });
          titles = titles.filter(x => x.toLowerCase() !== t);
        }
        this.sql.exec('UPDATE members SET titles = ? WHERE uid = ?', JSON.stringify(titles), target.uid);
        const p = this.person(this.member(target.uid));
        this.broadcast({ t: 'person', p });
        return this.send(ws, { t: 'who', p });
      }

      case 'role': {
        if (me.role !== 'host') return;
        const target = this.member(msg.uid);
        if (!target || target.role === 'host' || !['mod', 'member'].includes(msg.role)) return;
        if (target.role !== msg.role) this.log(me.uid, 'role', target.uid, 0, { from: target.role, to: msg.role });
        this.sql.exec('UPDATE members SET role = ? WHERE uid = ?', msg.role, target.uid);
        this.broadcast({ t: 'person', p: this.person(this.member(target.uid)) });
        return this.send(ws, { t: 'notice', text: msg.role === 'mod' ? `${target.name} is now a moderator.` : `${target.name} is no longer a moderator.` });
      }

      case 'report': {
        const row = this.one('SELECT id, room FROM messages WHERE id = ?', msg.id);
        if (!row || isPrivate(row.room || '')) return;
        this.sql.exec('INSERT INTO reports (msg_id, uid, reason, created) VALUES (?, ?, ?, ?)', row.id, me.uid, clean(msg.reason, 300), now);
        this.notifyMods({ t: 'reports', count: this.one('SELECT COUNT(*) AS n FROM reports WHERE resolved = 0').n });
        return this.send(ws, { t: 'notice', text: 'Thanks. Chance will take a look.' });
      }

      case 'reports': {
        if (!this.isMod(me)) return;
        const rows = this.all('SELECT r.id, r.msg_id, r.uid, r.reason, r.created FROM reports r WHERE resolved = 0 ORDER BY id DESC LIMIT 50');
        const msgs = rows.map(r => this.shape(this.one('SELECT * FROM messages WHERE id = ?', r.msg_id))).filter(Boolean);
        return this.send(ws, { t: 'reportlist', reports: rows, messages: msgs, people: this.peopleFor(msgs, rows.map(r => r.uid)) });
      }

      case 'resolve': {
        if (!this.isMod(me)) return;
        this.sql.exec('UPDATE reports SET resolved = 1 WHERE id = ?', msg.id);
        return this.notifyMods({ t: 'reports', count: this.one('SELECT COUNT(*) AS n FROM reports WHERE resolved = 0').n });
      }

      case 'history': {
        const msgs = this.page(att.room || '', Number(msg.before) || 0);
        return this.send(ws, { t: 'history', room: att.room || '', messages: msgs, people: this.peopleFor(msgs), done: msgs.length < PAGE });
      }

      case 'used': {
        this.useEmoji(me.uid, msg.e);
        return this.send(ws, { t: 'me', me: this.meFor(me.uid) });
      }

      case 'edit': {
        const row = this.one('SELECT * FROM messages WHERE id = ?', Number(msg.id));
        if (!row || row.deleted || row.uid !== me.uid || row.fwd || row.sup) return;
        if (me.muted_until > now && !isPrivate(row.room || '')) return this.send(ws, { t: 'error', text: 'You are muted for now. Try again later.' });
        const text = clean(msg.text, MAX_TEXT, true);
        if (!text && !row.image) return;
        if (text === row.text) return;
        const link = msg.nopreview || row.image ? '' : firstLink(text);
        const old = safeObj(row.preview);
        const cached = link ? (old && old.url === link ? old : this.cachedPreview(link)) : undefined;
        this.sql.exec('UPDATE messages SET text = ?, edited = ?, mentions = ?, preview = ? WHERE id = ?', text, now, JSON.stringify(isPrivate(row.room || '') ? [] : this.mentionsFrom(msg.mentions, me.uid)), cached ? JSON.stringify(cached) : '', row.id);
        if (link && cached === undefined) this.state.waitUntil(this.fillPreview(row.id, link));
        this.broadcast({ t: 'update', m: this.shape(this.one('SELECT * FROM messages WHERE id = ?', row.id)) });
        // replies quoting it show the new words
        for (const r of this.all('SELECT * FROM messages WHERE reply_to = ? AND deleted = 0', row.id)) this.broadcast({ t: 'update', m: this.shape(r) });
        return;
      }

      case 'search': {
        const q = clean(msg.q, 100);
        if (!q || q.length < 2) return this.send(ws, { t: 'results', q, scope: msg.scope, messages: [], people: {} });
        const like = '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%';
        const here = msg.scope !== 'all';
        const rows = this.all("SELECT m.* FROM messages m LEFT JOIN members p ON p.uid = m.uid WHERE m.deleted = 0 AND COALESCE(m.kind, '') = '' AND (m.room NOT LIKE 'saved:%' OR m.room = ?) AND (? = 0 OR m.room = ?) AND (m.text LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\') ORDER BY m.id DESC LIMIT 60", savedKey(me.uid), here ? 1 : 0, att.room || '', like, like);
        const msgs = this.shapeAll(rows);
        const x = await this.eps(); const rooms = {};
        for (const m of msgs) if (!(m.room in rooms)) rooms[m.room] = this.roomInfo(m.room, x).title;
        return this.send(ws, { t: 'results', q, scope: msg.scope, room: rooms[att.room || ''] || this.roomInfo(att.room || '', x).title, rooms, messages: msgs, people: this.peopleFor(msgs) });
      }

      case 'mentions': {
        const rows = this.all("SELECT * FROM messages WHERE deleted = 0 AND room NOT LIKE 'saved:%' AND mentions LIKE ? ORDER BY id DESC LIMIT 50", '%"' + me.uid + '"%');
        const msgs = this.shapeAll(rows);
        const x = await this.eps(); const rooms = {};
        for (const m of msgs) if (!(m.room in rooms)) rooms[m.room] = this.roomInfo(m.room, x).title;
        return this.send(ws, { t: 'mentionlist', messages: msgs, rooms, people: this.peopleFor(msgs) });
      }

      case 'thread': {
        // the whole conversation this message belongs to
        const start = this.one('SELECT * FROM messages WHERE id = ?', Number(msg.id));
        if (!start || !this.canSee(start, me.uid)) return this.send(ws, { t: 'notice', text: 'That message is no longer here.' });
        const seen = new Map([[start.id, start]]);
        let up = start;
        for (let i = 0; i < 50 && up.reply_to; i++) {
          up = this.one('SELECT * FROM messages WHERE id = ?', up.reply_to);
          if (!up || seen.has(up.id)) break;
          seen.set(up.id, up);
        }
        // the whole conversation: walk up to the first message, then take every reply under it, side branches included
        let root = start;
        for (const r of seen.values()) if (!r.reply_to || !seen.has(r.reply_to)) { if (r.id <= root.id) root = r; }
        let frontier = [root.id];
        while (frontier.length && seen.size < 300) {
          const next = [];
          for (const id of frontier) {
            for (const r of this.all('SELECT * FROM messages WHERE reply_to = ? ORDER BY id LIMIT 200', id)) {
              if (!seen.has(r.id)) { seen.set(r.id, r); next.push(r.id); }
            }
          }
          frontier = next;
        }
        const msgs = this.shapeAll([...seen.values()].filter(r => !r.deleted).sort((a, b) => a.id - b.id));
        if (!msgs.length) return this.send(ws, { t: 'notice', text: 'That message is no longer here.' });
        return this.send(ws, { t: 'thread', id: start.id, room: start.room || '', roomTitle: this.roomInfo(start.room || '', await this.eps()).title, messages: msgs, people: this.peopleFor(msgs) });
      }

      case 'typing': {
        if (!me.profile_done) return;
        const last = this.typingAt.get(me.uid) || 0;
        if (now - last < 2500) return;
        this.typingAt.set(me.uid, now);
        return this.broadcast({ t: 'typing', uid: me.uid, room: att.room || '' }, ws);
      }

      case 'who': {
        const p = this.person(this.member(msg.uid));
        if (!p) return;
        const extra = this.isMod(me) ? { muted_until: this.member(msg.uid).muted_until, source: this.member(msg.uid).source } : {};
        return this.send(ws, { t: 'who', p: { ...p, ...extra } });
      }

      case 'members': {
        const rows = this.all('SELECT * FROM members WHERE profile_done = 1 AND banned = 0 ORDER BY name COLLATE NOCASE LIMIT 500');
        const out = {}; for (const r of rows) out[r.uid] = this.person(r);
        return this.send(ws, { t: 'members', people: out, online: this.online(), quiet: !!msg.quiet });
      }

      case 'modlog': {
        if (me.role !== 'host') return;
        return this.send(ws, this.modlogFor());
      }

      case 'undo': {
        if (me.role !== 'host') return;
        const e = this.one('SELECT * FROM modlog WHERE id = ?', Number(msg.id));
        if (!e || e.undone || !UNDOABLE.includes(e.action)) return this.send(ws, this.modlogFor());
        let d = {}; try { d = JSON.parse(e.detail || '{}'); } catch (err) { /* keep empty */ }
        const target = e.target ? this.member(e.target) : null;
        let note = 'Undone.';
        if (e.action === 'delete') {
          const row = this.one('SELECT * FROM messages WHERE id = ?', e.msg_id);
          if (row && row.deleted) {
            this.sql.exec('UPDATE messages SET deleted = 0, pinned = ? WHERE id = ?', d.pinned ? 1 : 0, row.id);
            for (const r of (Array.isArray(d.reacts) ? d.reacts : [])) this.sql.exec('INSERT OR IGNORE INTO reactions (msg_id, uid, kind) VALUES (?, ?, ?)', row.id, r.uid, r.kind);
            const m = this.shape(this.one('SELECT * FROM messages WHERE id = ?', row.id));
            this.broadcast({ t: 'restore', m, people: this.peopleFor([m]) });
            if (row.reply_to) { const parent = this.one('SELECT * FROM messages WHERE id = ?', row.reply_to); if (parent) this.broadcast({ t: 'update', m: this.shape(parent) }); }
            for (const r of this.all('SELECT * FROM messages WHERE reply_to = ? AND deleted = 0', row.id)) this.broadcast({ t: 'update', m: this.shape(r) });
            const pins = this.pins(row.room); this.broadcast({ t: 'pins', room: row.room || '', pins, people: this.peopleFor(pins) });
            note = 'Message restored.';
          }
        } else if (e.action === 'pin' || e.action === 'unpin') {
          this.sql.exec('UPDATE messages SET pinned = ? WHERE id = ? AND deleted = 0', e.action === 'pin' ? 0 : 1, e.msg_id);
          const row = this.one('SELECT * FROM messages WHERE id = ?', e.msg_id);
          if (row) { this.broadcast({ t: 'update', m: this.shape(row) }); const pins = this.pins(row.room); this.broadcast({ t: 'pins', room: row.room || '', pins, people: this.peopleFor(pins) }); }
        } else if ((e.action === 'mute' || e.action === 'unmute') && target && target.role !== 'host') {
          const back = e.action === 'mute' ? (d.prev > Date.now() ? d.prev : 0) : (d.prev > Date.now() ? d.prev : 0);
          this.sql.exec('UPDATE members SET muted_until = ? WHERE uid = ?', back, target.uid);
          this.broadcast({ t: 'person', p: this.person(this.member(target.uid)) });
          note = back ? `${target.name || 'Member'} is muted again.` : `${target.name || 'Member'} can post again.`;
        } else if (e.action === 'remove' && target) {
          this.sql.exec('UPDATE members SET banned = 0 WHERE uid = ?', target.uid);
          note = `${target.name || 'Member'} can come back into the Circle.`;
        } else if (e.action === 'restore' && target && target.role !== 'host') {
          this.sql.exec('UPDATE members SET banned = 1 WHERE uid = ?', target.uid);
          this.kick(target.uid);
          note = `${target.name || 'Member'} is removed again.`;
        } else if (e.action === 'role' && target && target.role !== 'host' && ['mod', 'member'].includes(d.from)) {
          this.sql.exec('UPDATE members SET role = ? WHERE uid = ?', d.from, target.uid);
          this.broadcast({ t: 'person', p: this.person(this.member(target.uid)) });
        } else if ((e.action === 'title_add' || e.action === 'title_remove') && target && d.title) {
          const add = e.action === 'title_remove';
          if (String(d.title).toLowerCase() === 'initiator') this.sql.exec('UPDATE members SET no_init = ? WHERE uid = ?', add ? 0 : 1, target.uid);
          else {
            let titles = safeArr(target.titles).filter(x => x.toLowerCase() !== String(d.title).toLowerCase());
            if (add && titles.length < 5) titles.push(d.title);
            this.sql.exec('UPDATE members SET titles = ? WHERE uid = ?', JSON.stringify(titles), target.uid);
          }
          this.broadcast({ t: 'person', p: this.person(this.member(target.uid)) });
        } else return this.send(ws, { t: 'notice', text: 'That one cannot be undone now.' });
        this.sql.exec('UPDATE modlog SET undone = 1, undone_at = ?, undone_by = ? WHERE id = ?', Date.now(), me.uid, e.id);
        this.send(ws, { t: 'notice', text: note });
        return this.send(ws, this.modlogFor());
      }

      // the page reports messages that were on screen while the member was looking
      case 'seen': {
        if (!me.profile_done || !Array.isArray(msg.ids)) return;
        const changed = {};
        for (const id of msg.ids.slice(0, 200)) {
          if (!Number.isInteger(id)) continue;
          const row = this.one('SELECT uid, deleted FROM messages WHERE id = ?', id);
          if (!row || row.deleted || row.uid === me.uid) continue;
          if (!this.canSee(this.one('SELECT room FROM messages WHERE id = ?', id), me.uid)) continue;
          const before = this.viewCount(id);
          this.sql.exec('INSERT OR IGNORE INTO views (msg_id, uid) VALUES (?, ?)', id, me.uid);
          const after = this.viewCount(id);
          if (after !== before) changed[id] = after;
        }
        if (Object.keys(changed).length) this.broadcast({ t: 'views', v: changed });
        return;
      }

      case 'away': { ws.serializeAttachment(Object.assign({}, att, { away: !!msg.on })); if (!msg.on) this.sql.exec('UPDATE members SET push_unread = 0 WHERE uid = ?', me.uid); return; }

      case 'boltcolor': { // a founding member's own choice of colour for their bolt
        const BOLTS = ['', 'gold', 'blue', 'violet', 'green', 'rose', 'flame', 'red', 'white'];
        if (!BOLTS.includes(msg.c)) return;
        this.sql.exec('UPDATE members SET bolt = ? WHERE uid = ?', msg.c, me.uid);
        this.send(ws, { t: 'me', me: this.meFor(me.uid) });
        return this.broadcast({ t: 'person', p: this.person(this.member(me.uid)) });
      }

      case 'joinalerts': {
        if (me.role !== 'host') return;
        this.sql.exec('UPDATE members SET join_alerts = ? WHERE uid = ?', msg.on ? 1 : 0, me.uid);
        return this.send(ws, { t: 'me', me: this.meFor(me.uid) });
      }

      case 'notify': {
        if (['all', 'mentions', 'none'].includes(msg.level)) this.sql.exec('UPDATE members SET notify = ? WHERE uid = ?', msg.level, me.uid);
        return;
      }

      case 'room': { // move this connection into a room and send its messages
        const rk = await this.roomKey(msg.r, me.uid);
        if (!rk) return this.send(ws, { t: 'roomfail', r: String(msg.r || '').slice(0, 160) });
        const cur = ws.deserializeAttachment() || att;
        ws.serializeAttachment(Object.assign({}, cur, { room: rk.key }));
        const at = this.openAt(me.uid, rk.key);
        const msgs = at.messages, pins = this.pins(rk.key), sups = this.supersFor(rk.key);
        this.send(ws, { t: 'roomload', room: this.roomInfo(rk.key, await this.eps()), req: msg.r, messages: msgs, lastRead: at.lastRead, pins, supers: sups, people: this.peopleFor(msgs.concat(pins, sups), this.online()), done: at.done });
        this.presence();
        return;
      }

      case 'rooms': return this.send(ws, await this.roomsFor(me.uid));

      case 'thank': { // the host thanks a Super Chat (one tap, shows on the card for everyone)
        if (me.role !== 'host') return;
        const row = this.one('SELECT * FROM messages WHERE id = ? AND deleted = 0', Number(msg.id));
        if (!row || !row.sup) return;
        const sp = safeObj(row.sup) || {};
        if (sp.th) return;
        sp.th = now; sp.by = me.uid;
        this.sql.exec('UPDATE messages SET sup = ? WHERE id = ?', JSON.stringify(sp), row.id);
        const m = this.shape(this.one('SELECT * FROM messages WHERE id = ?', row.id));
        this.broadcast({ t: 'update', m });
        this.state.waitUntil(this.pushTo(row.uid, { title: 'Inner Circle', body: `${me.name || 'Chance'} thanked you for your Super Chat`, tag: 'ivc-thank-' + row.id, url: '/app/#/chat' + (row.room ? '?room=' + encodeURIComponent(row.room) : '') }));
        return;
      }

      case 'read': { // the page says everything up to this message in this room has been seen
        const id = Number(msg.id), room = typeof msg.room === 'string' ? msg.room : (att.room || '');
        if (!Number.isInteger(id) || id < 0 || !(room === '' || /^(ep|live):[a-z0-9-]{1,140}$/.test(room) || room === savedKey(me.uid))) return;
        this.sql.exec('INSERT OR IGNORE INTO room_state (uid, room) VALUES (?, ?)', me.uid, room);
        this.sql.exec('UPDATE room_state SET last_read = MAX(last_read, ?) WHERE uid = ? AND room = ?', id, me.uid, room);
        return;
      }

      case 'liveopen': { // host: open a live room before the episode exists
        if (me.role !== 'host') return;
        const title = clean(msg.title, 80);
        if (!title) return this.send(ws, { t: 'error', text: 'Give the live room a name.' });
        const key = 'live:' + Date.now().toString(36);
        const starts = liveStart(msg.starts, now); // 0 = live now (2026-11-23: the host is asked when it goes live)
        this.sql.exec('INSERT INTO rooms (key, title, created, created_by, starts, started) VALUES (?, ?, ?, ?, ?, ?)', key, title, now, me.uid, starts, starts ? 0 : 1);
        this.log(me.uid, 'room_open', '', 0, { live: key, title, starts });
        if (starts) await this.wakeAt(starts + 500);
        const row = this.one("INSERT INTO messages (uid, text, image, reply_to, created, kind, room) VALUES (?, ?, '', NULL, ?, 'live', '') RETURNING *", me.uid, key, now);
        const m = this.shape(row);
        this.broadcast({ t: 'msg', m, people: this.peopleFor([m]) });
        this.state.waitUntil(this.pushOut(m, this.member(me.uid)));
        for (const s of this.state.getWebSockets()) this.send(s, { t: 'roomsdirty' });
        return this.send(ws, { t: 'liveopened', key, starts });
      }

      case 'livetime': { // host: set or change when a live room goes live, or make it live now (starts 0)
        if (me.role !== 'host') return;
        const lr = this.one("SELECT * FROM rooms WHERE key = ? AND tied = ''", String(msg.key || ''));
        if (!lr) return this.send(ws, { t: 'error', text: 'That live room is already tied or gone.' });
        const starts = liveStart(msg.starts, now);
        if (msg.starts && !starts) return this.send(ws, { t: 'error', text: 'That time has already passed. Pick a later one, or choose Live now.' });
        this.log(me.uid, 'room_time', '', 0, { live: lr.key, title: lr.title, starts });
        if (starts) {
          this.sql.exec('UPDATE rooms SET starts = ?, started = 0 WHERE key = ?', starts, lr.key);
          await this.wakeAt(starts + 500);
        } else {
          this.sql.exec('UPDATE rooms SET starts = 0 WHERE key = ?', lr.key);
          if (!lr.started) this.goLive(lr.key); // members were told a time: tell them it is live now
        }
        for (const n of this.all("SELECT * FROM messages WHERE kind = 'live' AND text = ? AND deleted = 0", lr.key)) this.broadcast({ t: 'update', m: this.shape(n) });
        for (const s of this.state.getWebSockets()) this.send(s, { t: 'roomsdirty' });
        return this.send(ws, { t: 'notice', text: starts ? 'Start time set.' : 'The room is live now.' });
      }

      case 'livetie': { // host: tie a live room to its episode once the episode's page is live
        if (me.role !== 'host') return;
        const lr = this.one('SELECT * FROM rooms WHERE key = ?', String(msg.key || ''));
        if (!lr || lr.tied) return this.send(ws, { t: 'error', text: 'That live room is already tied or gone.' });
        const rk = await this.roomKey('ep:' + String(msg.slug || '').toLowerCase());
        if (!rk || !rk.key) return this.send(ws, { t: 'error', text: 'That episode is not live on the site yet. Tie the room once its page is published.' });
        this.tieRoom(lr.key, rk.key, me.uid);
        return this.send(ws, { t: 'notice', text: 'Live room tied to the episode.' });
      }

      case 'liveclose': { // host: end a live room without an episode (it stays readable)
        if (me.role !== 'host') return;
        this.sql.exec("UPDATE rooms SET closed = 1 WHERE key = ? AND tied = ''", String(msg.key || ''));
        for (const s of this.state.getWebSockets()) this.send(s, { t: 'roomsdirty' });
        return this.send(ws, { t: 'notice', text: 'Live room ended.' });
      }

      case 'livedelete': { // host: delete an untied live room for everyone (2026-11-23, Chance: a room opened by mistake)
        if (me.role !== 'host') return;
        const lr = this.one("SELECT * FROM rooms WHERE key = ? AND tied = ''", String(msg.key || ''));
        if (!lr) return this.send(ws, { t: 'error', text: 'That live room is already tied or gone.' });
        if (this.one("SELECT 1 AS x FROM messages WHERE room = ? AND deleted = 0 AND COALESCE(sup, '') != '' LIMIT 1", lr.key)) {
          return this.send(ws, { t: 'error', text: 'This room has a Super Chat in it, so it cannot be deleted. End it instead.' });
        }
        // everything in the room, its card in the main chat, and forwarded copies of it outside anyone's Saved messages
        const gone = this.all("SELECT * FROM messages WHERE deleted = 0 AND (room = ? OR (kind = 'live' AND text = ?) OR fwd LIKE ?)", lr.key, lr.key, '%"room":"' + lr.key + '"%')
          .filter(r => r.room === lr.key || !isPrivate(r.room || ''));
        for (const r of gone) {
          this.sql.exec('UPDATE messages SET deleted = 1, pinned = 0 WHERE id = ?', r.id);
          this.sql.exec('DELETE FROM reactions WHERE msg_id = ?', r.id);
        }
        this.sql.exec('DELETE FROM room_state WHERE room = ?', lr.key);
        this.sql.exec('DELETE FROM rooms WHERE key = ?', lr.key);
        this.log(me.uid, 'room_delete', '', 0, { live: lr.key, title: lr.title, messages: gone.filter(r => r.room === lr.key).length });
        for (const r of gone) if (r.room !== lr.key) this.broadcast({ t: 'update', m: this.shape(this.one('SELECT * FROM messages WHERE id = ?', r.id)) });
        const x = this.epx || { free: new Map(), plus: new Map(), plusByFree: new Map(), list: [] };
        for (const s of this.state.getWebSockets()) {
          if (s.readyState !== 1) continue;
          const a = s.deserializeAttachment();
          if (a && a.uid && a.room === lr.key) { // anyone inside goes back to the main chat
            s.serializeAttachment(Object.assign({}, a, { room: '' }));
            const msgs = this.page(''), pins = this.pins('');
            this.send(s, { t: 'roomload', room: this.roomInfo('', x), messages: msgs, pins, people: this.peopleFor(msgs.concat(pins)), done: msgs.length < PAGE });
          }
          this.send(s, { t: 'roomsdirty' });
        }
        this.broadcast({ t: 'pins', room: '', pins: this.pins('') });
        this.presence();
        return this.send(ws, { t: 'notice', text: 'Live room deleted.' });
      }

      // Save (to the member's own Saved messages) or Forward (to any room they can post in) a copy of a
      // message. The copy keeps who first wrote it, where and when, and stays as it was (Chance, 2026-10-11).
      case 'save': {
        if (!me.profile_done || !me.rules_ok) return;
        const src = this.one('SELECT * FROM messages WHERE id = ?', Number(msg.id));
        if (!src || src.deleted || !this.canSee(src, me.uid) || (src.kind || '') !== '' || (!src.text && !src.image)) return this.send(ws, { t: 'notice', text: 'That message is no longer here.' });
        const to = msg.to === undefined || msg.to === 'saved' ? 'saved' : msg.to;
        const rk = await this.roomKey(to, me.uid);
        if (!rk) return this.send(ws, { t: 'error', text: 'That room is not open.' });
        const room = rk.key, toSaved = isPrivate(room);
        if (!toSaved) {
          if (me.muted_until > now) return this.send(ws, { t: 'error', text: 'You are muted for now. Try again later.' });
          if (this.limited(me.uid)) return this.send(ws, { t: 'error', text: 'Easy there. A few seconds between messages, please.' });
        }
        // the original author and place; a copy of a copy points at the first one
        const prev = src.fwd ? safeObj(src.fwd) : null;
        const x = await this.eps();
        let f;
        if (prev && prev.uid) f = prev;
        else if (isPrivate(src.room || '')) f = { uid: src.uid, room: '', title: '', id: 0, created: src.created, note: true }; // a private note: no way back into Saved messages
        else f = { uid: src.uid, room: src.room || '', title: trimTo(this.roomInfo(src.room || '', x).title, 140), id: src.id, created: src.created };
        if (toSaved && f.id && this.one("SELECT 1 AS x FROM messages WHERE room = ? AND deleted = 0 AND fwd LIKE ?", room, '%"id":' + f.id + ',%')) {
          return this.send(ws, { t: 'saved', already: true, to: room, cid: clean(msg.cid, 40) });
        }
        const row = this.one('INSERT INTO messages (uid, text, image, reply_to, created, mentions, preview, room, fwd, images) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?) RETURNING *',
          me.uid, src.text || '', src.image || '', now, '[]', src.preview || '', room, JSON.stringify(f), src.images || '');
        const m = this.shape(row);
        const first = this.engage(me.uid, room);
        this.broadcast({ t: 'msg', m, cid: clean(msg.cid, 40), people: this.peopleFor([m]) });
        this.send(ws, { t: 'saved', to: room, title: this.roomInfo(room, x).title, id: row.id, cid: clean(msg.cid, 40) });
        if (first) this.toUser(me.uid, await this.roomsFor(me.uid));
        if (!toSaved) this.state.waitUntil(this.pushOut(m, this.member(me.uid)));
        return;
      }

      case 'ping': return this.send(ws, { t: 'pong' });
    }
  }

  // @mentions: keep only real members, at most 20
  mentionsFrom(list, self) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const u of list) {
      if (typeof u !== 'string' || u === self || out.includes(u)) continue;
      const m = this.member(u);
      if (m && m.profile_done && !m.banned) out.push(u);
      if (out.length >= 20) break;
    }
    return out;
  }

  useEmoji(uid, e) {
    if (!isEmoji(e)) return;
    const m = this.member(uid); if (!m) return;
    const list = [e].concat(safeArr(m.recent).filter(x => x !== e)).slice(0, 24);
    this.sql.exec('UPDATE members SET recent = ? WHERE uid = ?', JSON.stringify(list), uid);
  }

  // One place for the profile rules, used by the chat's profile screen and the account page.
  saveProfile(me, msg, now) {
    const name = clean(msg.name, 40);
    if (!name) return 'Please choose a display name.';
    const avatar = typeof msg.avatar === 'string' && ((msg.avatar.startsWith('sym:') && SYMBOLS.includes(msg.avatar.slice(4))) || /^img:circle\/[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(msg.avatar)) ? msg.avatar : '';
    const sign = s => SIGNS.includes(s) ? s : '';
    const interests = Array.isArray(msg.interests) ? msg.interests.map(x => clean(x, 40)).filter(Boolean).slice(0, 5) : [];
    const favorites = Array.isArray(msg.favorites) ? msg.favorites.map(x => clean(x, 120)).filter(s => /^[a-z0-9-]+$/.test(s)).slice(0, 3) : [];
    // A page from before links existed saves without them: what the member already has stays.
    const l = msg.links === undefined ? { links: safeObj(me.links) } : cleanLinks(msg.links);
    if (l.bad) return `Your ${l.bad} link does not look right.`;
    const joined = me.joined || now;
    this.sql.exec(`UPDATE members SET name = ?, avatar = ?, bio = ?, sun = ?, moon = ?, rising = ?, interests = ?, favorites = ?, links = ?, joined = ?, profile_done = 1 WHERE uid = ?`,
      name, avatar, clean(msg.bio, 160), sign(msg.sun), sign(msg.moon), sign(msg.rising), JSON.stringify(interests), JSON.stringify(favorites), JSON.stringify(l.links), joined, me.uid);
    return null;
  }

  meFor(uid) {
    const m = this.member(uid);
    return { ...this.person(m), rules_ok: !!m.rules_ok, profile_done: !!m.profile_done, email: m.email, recent: safeArr(m.recent), join_alerts: m.role === 'host' ? m.join_alerts !== 0 : undefined };
  }

  // ---- Super Chat
  superOn() { return !!this.env.STRIPE_SECRET_KEY || this.env.DEV_AUTH === '1'; }
  // Every Super Chat in the room stays in the row, newest first (Chance, 2026-11-10: no timer).
  supersFor(room) {
    return this.shapeAll(this.all("SELECT * FROM messages WHERE room = ? AND deleted = 0 AND sup != '' ORDER BY id DESC LIMIT 60", room || ''))
      .filter(m => m.sup);
  }
  async superStart({ uid, email, body, web, ip }) {
    let me = uid ? this.member(uid) : null;
    if (web) {
      // a visitor, or a member without a chat profile yet, sends under the name they give (or none)
      if (me && (me.banned || !me.profile_done)) me = null;
      if (me && me.muted_until > Date.now()) return json({ error: 'You are muted in the chat for now. Try again later.' }, 403);
      const now = Date.now(), k = 'ip:' + (ip || 'x'), list = (this.rate.get(k) || []).filter(t => now - t < 10 * 60 * 1000);
      if (list.length >= 8) { this.rate.set(k, list); return json({ error: 'Too many tries. Please wait a few minutes.' }, 429); }
      list.push(now); this.rate.set(k, list);
      if (!me) { uid = 'web'; email = ''; }
    } else {
      if (!me || me.banned || !me.profile_done || !me.rules_ok) return json({ error: 'Finish joining the chat first.' }, 403);
      if (me.muted_until > Date.now()) return json({ error: 'You are muted for now. Try again later.' }, 403);
    }
    const name = uid === 'web' ? clean(body && body.name, 40) : '';
    if (web && body && body.page === 'home') body.room = 'main';
    else if (web) body.room = String(body && body.page || '');
    if (!this.superOn()) return json({ error: 'Super Chat is not switched on yet.' }, 503);
    const amount = Math.round(Number(body && body.amount));
    if (!Number.isFinite(amount) || amount < SUP_MIN || amount > SUP_MAX) return json({ error: `Pick an amount from ${money(SUP_MIN)} to ${money(SUP_MAX)}.` }, 400);
    const text = clean(body && body.text, 300, true);
    const rk = await this.roomKey(body && body.room, uid);
    if (!rk || isPrivate(rk.key)) return json({ error: 'That room is not open.' }, 400);
    const title = rk.key ? trimTo(this.roomInfo(rk.key, await this.eps()).title, 120) : 'Inner Circle Chat';
    const now = Date.now();
    this.sql.exec("DELETE FROM supers WHERE status = 'open' AND created < ?", now - 2 * 24 * 3600 * 1000);
    let sid, cs = '', fake = false;
    if (!this.env.STRIPE_SECRET_KEY) { // local testing only (DEV_AUTH): no money moves
      sid = 'fake_' + crypto.randomUUID(); fake = true;
    } else {
      try {
        const s = await stripe(this.env, 'POST', 'checkout/sessions', {
          mode: 'payment', ui_mode: 'embedded', redirect_on_completion: 'never',
          customer_email: email && /@/.test(email) ? email : undefined,
          line_items: { 0: { quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name: 'Super Chat', description: 'InnerVerse Inner Circle, ' + title } } } },
          payment_intent_data: { description: 'Inner Circle Super Chat', metadata: { ivc: 'super', uid } },
          metadata: { ivc: 'super', uid, room: rk.key, from: web ? 'website' : 'chat' },
        });
        sid = s.id; cs = s.client_secret;
      } catch (e) { return json({ error: 'Payment could not start. Please try again.' }, 502); }
    }
    this.sql.exec('INSERT OR REPLACE INTO supers (sid, uid, room, amount, text, created, name, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', sid, uid, rk.key, amount, text, now, name, web ? 'web' : '');
    return json({ sid, clientSecret: cs, publishableKey: this.env.STRIPE_PUBLISHABLE_KEY || '', fake });
  }
  async superConfirm({ uid, body, hook, web }) {
    const sid = String(body && body.sid || '');
    const p = /^(cs_(test|live)_|fake_)[A-Za-z0-9_-]{6,200}$/.test(sid) ? this.one('SELECT * FROM supers WHERE sid = ?', sid) : null;
    // the session id is the proof for a website Super Chat (a visitor has no sign-in); the chat's own need the member
    if (!p || (!web && !hook && p.uid !== uid) || (web && p.src !== 'web')) return json({ error: 'not found' }, 404);
    if (p.status === 'posted') return json({ ok: true, id: p.msg_id });
    if (sid.startsWith('fake_')) { if (this.env.DEV_AUTH !== '1' || this.env.STRIPE_SECRET_KEY) return json({ error: 'not found' }, 404); }
    else {
      let s; try { s = await stripe(this.env, 'GET', 'checkout/sessions/' + sid); } catch (e) { return json({ error: 'Could not check the payment yet.' }, 502); }
      if (s.payment_status !== 'paid' || (s.metadata || {}).uid !== p.uid || s.amount_total !== p.amount) return json({ pending: true });
      // the webhook and the page can both arrive; the row check below keeps it to one post
      const again = this.one('SELECT status, msg_id FROM supers WHERE sid = ?', sid);
      if (again.status === 'posted') return json({ ok: true, id: again.msg_id });
    }
    const now = Date.now(), mins = supMinutes(p.amount);
    const sup = { a: p.amount, until: mins ? now + mins * 60 * 1000 : 0 };
    if (p.src === 'web') sup.web = 1;
    if (p.uid === 'web') sup.n = p.name || '';
    const row = this.one("INSERT INTO messages (uid, text, image, reply_to, created, mentions, preview, room, sup) VALUES (?, ?, '', NULL, ?, '[]', '', ?, ?) RETURNING *", p.uid, p.text, now, p.room, JSON.stringify(sup));
    this.sql.exec("UPDATE supers SET status = 'posted', msg_id = ? WHERE sid = ?", row.id, sid);
    const m = this.shape(row);
    const author = p.uid === 'web' ? { uid: 'web', name: p.name || 'Someone', avatar: '' } : this.member(p.uid);
    const first = p.uid !== 'web' && this.engage(p.uid, p.room);
    this.broadcast({ t: 'msg', m, people: this.peopleFor([m]) });
    if (first) this.toUser(p.uid, await this.roomsFor(p.uid));
    this.state.waitUntil(this.pushOut(m, author));
    return json({ ok: true, id: row.id });
  }
  // the public list on a website page: only Super Chats sent from the website (what members send inside
  // the chat stays in the chat), newest 12, with the name to show and whether Chance thanked it
  async superList({ page }) {
    const rk = page === 'home' ? { key: '' } : await this.roomKey(page, '');
    if (!rk) return json({ items: [] });
    const rows = this.all("SELECT id, uid, text, created, sup FROM messages WHERE room = ? AND deleted = 0 AND sup LIKE '%\"web\":1%' ORDER BY id DESC LIMIT 12", rk.key);
    const items = rows.map(r => {
      const sp = safeObj(r.sup) || {}, mem = r.uid !== 'web' ? this.member(r.uid) : null;
      return { id: r.id, name: mem ? mem.name || 'A member' : (sp.n || ''), member: !!mem, amount: sp.a, text: r.text, created: r.created, thanked: !!sp.th };
    });
    return json({ items });
  }
  async pushTo(uid, obj) {
    try {
      const vapid = await this.vapid();
      for (const s of this.all('SELECT * FROM push_subs WHERE uid = ?', uid)) {
        try { const r = await sendPush(s, JSON.stringify(obj), vapid); if (r.status === 404 || r.status === 410) this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint); } catch (e) { /* next time */ }
      }
    } catch (e) { /* pushes never break the chat */ }
  }

  toUser(uid, obj) {
    for (const ws of this.state.getWebSockets()) { const a = ws.deserializeAttachment(); if (a && a.uid === uid) this.send(ws, obj); }
  }

  notifyMods(obj) {
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.uid) continue;
      const m = this.member(a.uid);
      if (this.isMod(m)) this.send(ws, obj);
    }
  }

  async webSocketClose(ws) { this.presence(ws); }
  async webSocketError(ws) { this.presence(ws); }
}

function clean(v, max, multiline) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/\r\n?/g, '\n');
  s = multiline ? s.replace(/\n{4,}/g, '\n\n\n') : s.replace(/\s+/g, ' ');
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// ---------------------------------------------------------------- link previews
// The first web link in a message, unless it is one of our own episode pages (those get the episode card).
function firstLink(text) {
  const m = String(text || '').match(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/);
  if (!m) return '';
  try {
    const u = new URL(m[1]);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return '';
    if (/(^|\.)innerversepodcast\.com$/i.test(u.hostname) && /^\/(episodes|plus)\/[^/]+/i.test(u.pathname)) return '';
    return u.href.slice(0, 800);
  } catch (e) { return ''; }
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unent = s => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e.toLowerCase()] ?? all));
// a scheduled live room's start (2026-11-23): a time at least a minute ahead and within 60 days, else 0 (live now)
const liveStart = (v, now) => { const t = Number(v); return Number.isFinite(t) && t > now + 60000 && t < now + 60 * 86400e3 ? Math.round(t) : 0; };
// that start as a phone notification says it, in Chance's time (Central)
function ctWhen(t) {
  const tz = 'America/Chicago';
  try {
    const day = d => new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(t);
    const that = day(t), when = that === day(Date.now()) ? 'today' : that === day(Date.now() + 86400e3) ? 'tomorrow'
      : new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(t);
    return `${when} at ${time} CT`;
  } catch (e) { return 'soon'; }
}
const trimTo = (s, n) => { s = unent(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const httpsUrl = (u, base) => { try { const x = new URL(unent(u).trim(), base); if (x.protocol === 'http:') x.protocol = 'https:'; return x.protocol === 'https:' ? x.href.slice(0, 800) : ''; } catch (e) { return ''; } };
function ytId(u) {
  const h = u.hostname.replace(/^(www|m|music)\./, '');
  if (h === 'youtu.be') return { id: u.pathname.slice(1).split('/')[0], vertical: false };
  if (h !== 'youtube.com' && h !== 'youtube-nocookie.com') return null;
  const sh = u.pathname.match(/^\/shorts\/([\w-]{6,})/); if (sh) return { id: sh[1], vertical: true };
  const lv = u.pathname.match(/^\/(?:live|embed)\/([\w-]{6,})/); if (lv) return { id: lv[1], vertical: false };
  const v = u.searchParams.get('v'); return v ? { id: v, vertical: false } : null;
}
const secsFrom = t => { if (!t) return 0; if (/^\d+$/.test(t)) return Number(t); const m = String(t).match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/); return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0; };
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; InnerVerseBot/1.0; +https://innerversepodcast.com)', Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
  return r.ok ? r.json() : null;
}
async function fetchPreview(url) {
  const u = new URL(url);
  // YouTube: title, channel and thumbnail from its own oEmbed; plays right in the chat
  const yt = ytId(u);
  if (yt && /^[\w-]{6,20}$/.test(yt.id)) {
    const o = await getJson('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + yt.id)).catch(() => null);
    return {
      url, site: yt.vertical ? 'YouTube Shorts' : 'YouTube', title: trimTo(o && o.title || 'YouTube video', 200), desc: trimTo(o && o.author_name || '', 120),
      image: yt.vertical ? `https://i.ytimg.com/vi/${yt.id}/oar2.jpg` : `https://i.ytimg.com/vi/${yt.id}/hqdefault.jpg`,
      fallback: `https://i.ytimg.com/vi/${yt.id}/hqdefault.jpg`,
      video: { kind: 'youtube', id: yt.id, vertical: yt.vertical, start: secsFrom(u.searchParams.get('t') || u.searchParams.get('start')) },
    };
  }
  const host = u.hostname.replace(/^www\./, '');
  // Vimeo
  const vm = (host === 'vimeo.com' || host === 'player.vimeo.com') && u.pathname.match(/^\/(?:video\/)?(\d{5,})(?:\/([0-9a-f]{6,}))?/);
  if (vm) {
    const o = await getJson('https://vimeo.com/api/oembed.json?url=' + encodeURIComponent('https://vimeo.com/' + vm[1] + (vm[2] ? '/' + vm[2] : ''))).catch(() => null);
    const video = { kind: 'vimeo', id: vm[1], hash: vm[2] || u.searchParams.get('h') || '', vertical: !!(o && o.height > o.width) };
    if (o && o.title) return { url, site: 'Vimeo', title: trimTo(o.title, 200), desc: trimTo(o.author_name || '', 120), image: httpsUrl(o.thumbnail_url || ''), video };
    const g = await pagePreview(url).catch(() => null);
    return g ? Object.assign(g, { site: 'Vimeo', video }) : { url, site: 'Vimeo', title: 'Vimeo video', desc: '', image: '', video };
  }
  // Rumble
  if (host === 'rumble.com') {
    const o = await getJson('https://rumble.com/api/Media/oembed.json?url=' + encodeURIComponent(url)).catch(() => null);
    const src = o && String(o.html || '').match(/src="(https:\/\/rumble\.com\/embed\/[^"]+)"/);
    if (o && src) return { url, site: 'Rumble', title: trimTo(o.title, 200), desc: trimTo(o.author_name || '', 120), image: httpsUrl(o.thumbnail_url), video: { kind: 'rumble', src: src[1], vertical: o.height > o.width } };
  }
  return pagePreview(url);
}
// anything else: the page's own sharing tags (Open Graph and Twitter cards), as other apps read them
async function pagePreview(url) {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; InnerVerseBot/1.0; +https://innerversepodcast.com) facebookexternalhit/1.1', Accept: 'text/html,application/xhtml+xml;q=0.9,image/*;q=0.8,*/*;q=0.5', 'Accept-Language': 'en' } });
  if (!r.ok) return null;
  const type = r.headers.get('Content-Type') || '';
  const base = r.url || url;
  if (/^image\//.test(type)) { try { r.body && r.body.cancel(); } catch (e) {} return { url, site: new URL(base).hostname.replace(/^www\./, ''), title: '', desc: '', image: httpsUrl(base) }; }
  if (!/html/.test(type)) { try { r.body && r.body.cancel(); } catch (e) {} return null; }
  // read at most 600 KB of the page
  const reader = r.body.getReader(); const chunks = []; let got = 0;
  while (got < 600000) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; }
  try { reader.cancel(); } catch (e) {}
  const html = new TextDecoder().decode(chunks.length === 1 ? chunks[0] : chunks.reduce((a, c) => { const t = new Uint8Array(a.length + c.length); t.set(a); t.set(c, a.length); return t; }, new Uint8Array()));
  const meta = {}; let title = '', inTitle = false;
  await new HTMLRewriter()
    .on('meta', { element(e) { const k = (e.getAttribute('property') || e.getAttribute('name') || '').toLowerCase(); const v = e.getAttribute('content'); if (k && v != null && !(k in meta)) meta[k] = v; } })
    .on('title', { element() { inTitle = true; }, text(t) { if (inTitle && title.length < 400) title += t.text; if (t.lastInTextNode) inTitle = false; } })
    .transform(new Response(html, { headers: { 'Content-Type': 'text/html' } })).text();
  const pick = (...ks) => { for (const k of ks) if (meta[k]) return meta[k]; return ''; };
  const t = trimTo(pick('og:title', 'twitter:title') || title, 200);
  const d = trimTo(pick('og:description', 'twitter:description', 'description'), 300);
  const img = httpsUrl(pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'), base);
  if (!t && !img) return null;
  const w = Number(meta['og:image:width'] || 0), h = Number(meta['og:image:height'] || 0);
  const big = (meta['twitter:card'] || '') === 'summary_large_image' || (w && h ? w >= h * 1.3 && w >= 400 : !!img);
  return { url, site: trimTo(pick('og:site_name') || new URL(base).hostname.replace(/^www\./, ''), 60), title: t, desc: d, image: img, big };
}

// Saved messages (2026-10-11): one private room per member, 'saved:<uid>'
function savedKey(uid) { return 'saved:' + uid; }
function isPrivate(key) { return typeof key === 'string' && key.startsWith('saved:'); }
function ownerOf(key) { return isPrivate(key) ? key.slice(6) : ''; }
function safeObj(s) { try { const o = JSON.parse(s || 'null'); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; } }
// photo albums (2026-11-14): a member's list of uploaded images with their sizes, 2 to 10 kept
const MEDIA_KEY = /^circle\/[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
function albumFrom(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v.slice(0, 10)) {
    if (!x || typeof x.k !== 'string' || !MEDIA_KEY.test(x.k)) continue;
    const w = Math.round(Number(x.w)), h = Math.round(Number(x.h));
    const it = { k: x.k, w: w > 0 && w < 40000 ? w : 1, h: h > 0 && h < 40000 ? h : 1 };
    // a video (2026-11-26): `k` is its cover picture, `v` the clip, `d` its length in seconds, `s` its size, `q` 1 when sent without sound
    if (typeof x.v === 'string' && VIDEO_KEY.test(x.v)) {
      const d = Math.round(Number(x.d) * 10) / 10, s = Math.round(Number(x.s));
      if (!(d > 0) || d > VIDEO_MAX_SECONDS + 2) continue;
      it.v = x.v; it.d = d;
      if (s > 0 && s <= MAX_VIDEO) it.s = s;
      if (x.q) it.q = 1;
    }
    out.push(it);
  }
  return out.length > 1 || (out.length && out[0].v) ? out : []; // one photo alone travels in `image`; one video keeps its details here
}
// "Photo", "3 photos", "Video", "2 videos" or "4 photos and videos" for a message's pictures (push text)
function mediaWords(m) {
  const list = Array.isArray(m.images) ? m.images : [], n = Math.max(1, list.length), vids = list.filter(x => x && x.v).length;
  if (!vids) return '\u{1F4F7} ' + (n > 1 ? n + ' photos' : 'Photo');
  if (vids === n) return '\u{1F3A5} ' + (n > 1 ? n + ' videos' : 'Video');
  return '\u{1F4F7} ' + n + ' photos and videos';
}
const hasVideo = images => typeof images === 'string' && images.includes('"v":"circle/');
function safeObj(s) { try { const o = JSON.parse(s || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } }
function safeArr(s) { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
