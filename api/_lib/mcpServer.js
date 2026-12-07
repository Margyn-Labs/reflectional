/**
 * api/_lib/mcpServer.js
 * Margyn as a Claude connector (MCP, Model Context Protocol). Added 2026-11-28.
 *
 * Claude (claude.ai "Add custom connector", Claude Desktop, Claude Code) talks to
 * https://www.margynlabs.com/mcp. The owner (or a team member) signs in once on
 * margynlabs.com/connect-claude.html and clicks Allow; after that Claude can ask
 * the same books questions as the Margyn panel, voice and WhatsApp
 * (_lib/booksTools.js), plus Pulse Score, forecast, month report packs, report
 * starters and actions (_lib/mcpTools.js), with the same team permissions.
 * Actions run only after the person confirms, through the pipeline WhatsApp uses.
 *
 * Routed from api/ask-margyn.js (?action=mcp | oauth-*) so the project stays at
 * 12 Vercel functions; vercel.json maps the public paths:
 *   POST /mcp                                     JSON-RPC (Streamable HTTP, stateless, JSON replies)
 *   GET  /.well-known/oauth-protected-resource    where to sign in (RFC 9728)
 *   GET  /.well-known/oauth-authorization-server  sign-in endpoints (RFC 8414)
 *   POST /oauth/register                          client registration (RFC 7591), stateless
 *   GET  /oauth/authorize                         -> connect-claude.html (the Allow page)
 *   POST /oauth/token                             code + PKCE -> keys; refresh rotates
 *   ?action=oauth-client   GET   what the Allow page shows about the app asking
 *   ?action=oauth-approve  POST  signed-in person clicked Allow -> redirect with a code
 *   ?action=mcp-connections GET/POST  list / remove this person's Claude connections
 *
 * Keys: random, only sha256 hashes stored (public.mcp_tokens, 2026-11-28-claude-connector.sql).
 * Client ids and sign-in codes are HMAC-signed, so neither needs a table; a code can
 * still only be used once (code_hash is unique on mcp_tokens).
 *
 * CommonJS, zero-npm.
 */

const crypto = require('crypto');

const VERSION = '1.0.0';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SCOPE = 'books:read';
const ACCESS_MS = 24 * 60 * 60 * 1000;          // a day; Claude refreshes on its own
const REFRESH_MS = 90 * 24 * 60 * 60 * 1000;    // 90 days without use and the owner signs in again
const CODE_MS = 3 * 60 * 1000;
const MAX_TEXT = 120000;                         // one tool answer, in characters

const TITLES = {
  change_my_updates: 'Change my WhatsApp updates',
  mute_update_topic: 'Leave a topic out of updates',
  remember_this: 'Remember a preference',
  forget_this: 'Forget a preference',
  my_settings: 'My Margyn settings',
  books_summary: 'Books summary',
  books_breakdown: 'Break a figure down',
  customer_or_vendor: 'Customer or vendor',
  products: 'Product margins',
  money_owed: 'Money owed',
  find_entries: 'Find entries',
  cash_and_loans: 'Cash and loans',
  cash_flow_statement: 'Cash flow statement',
  borrowing_history: 'Overdraft and loan history',
  what_needs_attention: 'What needs attention',
  books_health_check: 'Books health check',
  how_its_calculated: 'How a figure is calculated'
};

const INSTRUCTIONS = [
  'Margyn reads one Indian business\'s books (Tally, Zoho Books or Odoo) and answers from every synced entry, not a sample.',
  'Amounts are in rupees, written the Indian way (₹1,24,500; L = lakh, Cr = crore). Dates are India time. The year is the Indian financial year (April to March) unless the person says otherwise.',
  'Start with what_needs_attention for "how is the business doing"; money_owed for who owes what; cash_and_loans for cash; books_breakdown for any figure by month, customer, vendor, ledger or item; pulse_score for health and trends; cash_forecast for the weeks ahead.',
  'For any report, deck, MIS or spreadsheet: call about_business and month_report_pack first, then build the file yourself (PowerPoint, Excel, Word, PDF, charts) from those figures. The report starters (prompts) show good layouts.',
  'Actions (remind a customer on WhatsApp, approve an import, mark something paid, pause reminders and more): propose_action first, show the person exactly what will happen, and call confirm_action only after they clearly say yes. Never confirm on your own.',
  'Quote figures as Margyn gives them and say which period they cover. If a tool says data is missing or stale, say so plainly instead of guessing.'
].join(' ');

/* ---------- small helpers ---------- */

function secret() {
  return process.env.MARGYN_MCP_SECRET || process.env.MARGYN_RESUME_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'margyn-mcp';
}
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const mac = (s) => b64u(crypto.createHmac('sha256', secret()).update(String(s)).digest()).slice(0, 32);
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function sign(prefix, obj) {
  const body = b64u(JSON.stringify(obj));
  return prefix + body + '.' + mac(prefix + body);
}
function unsign(prefix, tok) {
  const s = String(tok || '');
  if (!s.startsWith(prefix)) return null;
  const dot = s.lastIndexOf('.');
  if (dot <= prefix.length) return null;
  const body = s.slice(prefix.length, dot);
  if (!safeEq(s.slice(dot + 1), mac(prefix + body))) return null;
  try { return JSON.parse(unb64u(body).toString('utf8')); } catch (e) { return null; }
}
const randomKey = (prefix) => prefix + b64u(crypto.randomBytes(32));

function baseUrl(req) {
  if (process.env.MARGYN_PUBLIC_URL) return process.env.MARGYN_PUBLIC_URL.replace(/\/+$/, '');
  const h = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || 'www.margynlabs.com';
  const proto = (req.headers && req.headers['x-forwarded-proto']) || (/^(localhost|127\.0\.0\.1)(:|$)/.test(h) ? 'http' : 'https');
  return proto + '://' + h;
}

function bodyOf(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  const s = Buffer.isBuffer(b) ? b.toString('utf8') : (typeof b === 'string' ? b : '');
  if (!s) return {};
  try { return JSON.parse(s); } catch (e) { /* form */ }
  const out = {};
  for (const [k, v] of new URLSearchParams(s)) out[k] = v;
  return out;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, X-Margyn-Account');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
}
function send(res, status, obj) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(obj);
}

/* ---------- registered apps (stateless client ids) ---------- */

/** May Claude send the person back here? https anywhere, or http only to this computer. */
function goodRedirect(u) {
  if (typeof u !== 'string' || u.length > 500) return false;
  let p; try { p = new URL(u); } catch (e) { return false; }
  if (p.hash) return false;
  if (p.protocol === 'https:') return true;
  return p.protocol === 'http:' && (p.hostname === 'localhost' || p.hostname === '127.0.0.1' || p.hostname === '[::1]');
}
/** Same address, except a loopback address may use any port (RFC 8252 §7.3). */
function sameRedirect(registered, given) {
  if (registered === given) return true;
  let a, b; try { a = new URL(registered); b = new URL(given); } catch (e) { return false; }
  const loop = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  return a.protocol === 'http:' && loop(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}
function readClient(clientId) {
  const c = unsign('mgc_', clientId);
  if (!c || !Array.isArray(c.r) || !c.r.length) return null;
  return { name: String(c.n || 'An app').slice(0, 80), redirect_uris: c.r };
}
function clientRedirectOk(clientId, redirectUri) {
  const c = readClient(clientId);
  return !!(c && goodRedirect(redirectUri) && c.redirect_uris.some((r) => sameRedirect(r, redirectUri)));
}

function register(req, res) {
  const b = bodyOf(req);
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 5 || !uris.every(goodRedirect)) {
    return send(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be 1-5 https addresses (or http://localhost).' });
  }
  const name = String(b.client_name || 'Claude').replace(/[\u0000-\u001f<>]/g, '').slice(0, 80) || 'Claude';
  const client_id = sign('mgc_', { n: name, r: uris });
  return send(res, 201, {
    client_id, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(Date.now() / 1000),
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: 'none', scope: SCOPE
  });
}

/* ---------- discovery ---------- */

function resourceMeta(req, res) {
  const base = baseUrl(req);
  return send(res, 200, {
    resource: base + '/mcp', authorization_servers: [base], scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'], resource_name: 'Margyn'
  });
}
function serverMeta(req, res) {
  const base = baseUrl(req);
  return send(res, 200, {
    issuer: base,
    authorization_endpoint: base + '/oauth/authorize',
    token_endpoint: base + '/oauth/token',
    registration_endpoint: base + '/oauth/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
    service_documentation: base + '/connect-claude.html'
  });
}

/* ---------- the Allow page ---------- */

// GET ?action=oauth-client&client_id&redirect_uri: what the page tells the person (no sign-in needed).
function clientInfo(req, res) {
  const q = req.query || {};
  const c = readClient(q.client_id);
  if (!c || !clientRedirectOk(q.client_id, q.redirect_uri)) return send(res, 400, { ok: false, error: 'This sign-in link is broken or not from a known app. Start again from Claude.' });
  return send(res, 200, { ok: true, name: c.name, returns_to: new URL(q.redirect_uri).host });
}

// POST ?action=oauth-approve { client_id, redirect_uri, code_challenge, code_challenge_method, state, deny }
// Signed in with Margyn (Bearer = Supabase session; X-Margyn-Account picks a business they're a member of).
async function approve(req, res, deps) {
  const user = await deps.getUserFromRequest(req).catch(() => null);
  if (!user || !user.id) return send(res, 401, { error: 'Sign in to Margyn first.' });
  const b = bodyOf(req);
  if (!clientRedirectOk(b.client_id, b.redirect_uri)) return send(res, 400, { error: 'This sign-in link is broken. Start again from Claude.' });
  const back = new URL(b.redirect_uri);
  if (b.state) back.searchParams.set('state', String(b.state).slice(0, 500));
  if (b.deny) {
    back.searchParams.set('error', 'access_denied');
    return send(res, 200, { redirect: back.toString() });
  }
  if (b.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(b.code_challenge || ''))) {
    return send(res, 400, { error: 'This app didn\'t send a secure sign-in request (PKCE S256). Start again from Claude.' });
  }
  const code = sign('mgcode_', {
    u: user.auth_id || user.id, a: user.id, c: sha(b.client_id).slice(0, 24), r: b.redirect_uri,
    ch: b.code_challenge, n: readClient(b.client_id).name, exp: deps.now() + CODE_MS, x: b64u(crypto.randomBytes(9))
  });
  back.searchParams.set('code', code);
  return send(res, 200, { redirect: back.toString() });
}

/* ---------- keys ---------- */

function tokenReply(access, refresh) {
  return { access_token: access, token_type: 'Bearer', expires_in: Math.floor(ACCESS_MS / 1000), refresh_token: refresh, scope: SCOPE };
}
const oauthErr = (res, status, error, d) => send(res, status, { error, error_description: d });

async function token(req, res, deps) {
  const b = bodyOf(req);
  const now = deps.now();
  if (b.grant_type === 'authorization_code') {
    const c = unsign('mgcode_', b.code);
    if (!c || c.exp < now) return oauthErr(res, 400, 'invalid_grant', 'The sign-in code is wrong or has expired. Connect again.');
    if (!b.client_id || sha(b.client_id).slice(0, 24) !== c.c || b.redirect_uri !== c.r) return oauthErr(res, 400, 'invalid_grant', 'The sign-in code was issued to a different app.');
    if (!b.code_verifier || b64u(crypto.createHash('sha256').update(String(b.code_verifier)).digest()) !== c.ch) return oauthErr(res, 400, 'invalid_grant', 'PKCE check failed.');
    const access = randomKey('mga_'), refresh = randomKey('mgr_');
    try {
      await deps.insertRows('mcp_tokens', [{
        auth_id: c.u, account_id: c.a, client_name: c.n || null, code_hash: sha(b.code),
        access_hash: sha(access), refresh_hash: sha(refresh),
        access_expires_at: new Date(now + ACCESS_MS).toISOString(), refresh_expires_at: new Date(now + REFRESH_MS).toISOString()
      }]);
    } catch (e) {
      if (/duplicate|23505|unique/i.test(e.message)) return oauthErr(res, 400, 'invalid_grant', 'This sign-in code was already used. Connect again.');
      console.error('[mcp] token insert failed:', e.message);
      return oauthErr(res, 500, 'server_error', 'Margyn couldn\'t finish connecting (is 2026-11-28-claude-connector.sql run?).');
    }
    return send(res, 200, tokenReply(access, refresh));
  }
  if (b.grant_type === 'refresh_token') {
    const rows = await deps.selectRows('mcp_tokens', `select=id,refresh_expires_at,revoked_at&refresh_hash=eq.${sha(b.refresh_token || '')}&limit=1`).catch(() => []);
    const row = rows[0];
    if (!row || row.revoked_at || !row.refresh_expires_at || Date.parse(row.refresh_expires_at) < now) {
      return oauthErr(res, 400, 'invalid_grant', 'This connection was removed or has expired. Connect Margyn again.');
    }
    const access = randomKey('mga_'), refresh = randomKey('mgr_');
    await deps.updateRows('mcp_tokens', `id=eq.${row.id}`, {
      access_hash: sha(access), refresh_hash: sha(refresh),
      access_expires_at: new Date(now + ACCESS_MS).toISOString(), refresh_expires_at: new Date(now + REFRESH_MS).toISOString()
    });
    return send(res, 200, tokenReply(access, refresh));
  }
  return oauthErr(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

/* Which business and what this key may see. null = no good key. Cached a minute per instance. */
const _keys = new Map();
async function whoFor(req, deps) {
  const h = (req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  const m = /^Bearer\s+(mga_[A-Za-z0-9_-]{20,})$/.exec(h.trim());
  if (!m) return null;
  const hash = sha(m[1]), now = deps.now();
  const hit = _keys.get(hash);
  if (hit && now - hit.at < 60000 && now < hit.who.exp) return hit.who;
  const rows = await deps.selectRows('mcp_tokens', `select=id,auth_id,account_id,access_expires_at,revoked_at,calls&access_hash=eq.${hash}&limit=1`).catch(() => []);
  const row = rows[0];
  if (!row || row.revoked_at || Date.parse(row.access_expires_at) < now) return null;
  let perms = null, name = null;   // the owner sees everything
  if (row.auth_id !== row.account_id) {
    // A team member: their access today, not when they clicked Allow. Removed from the team = key stops working.
    const mem = await deps.selectRows('account_members',
      `select=role,permissions,name&account_id=eq.${row.account_id}&user_id=eq.${row.auth_id}&status=eq.active&limit=1`).catch(() => []);
    if (!mem.length) return null;
    perms = require('./teamAccess').effectivePermissions(mem[0].role, mem[0].permissions);
    name = mem[0].name || null;
  }
  const who = { tokenId: row.id, accountId: row.account_id, authId: row.auth_id, perms, name, calls: row.calls || 0, exp: Date.parse(row.access_expires_at) };
  _keys.set(hash, { at: now, who });
  while (_keys.size > 500) _keys.delete(_keys.keys().next().value);
  return who;
}
// Per key: at most RATE_PER_MIN tool calls a minute (in memory, per instance). Generous for a person working in Claude,
// a stop for a runaway loop. MCP_RATE_PER_MIN in Vercel changes it.
const RATE_PER_MIN = Number(process.env.MCP_RATE_PER_MIN) || 60;
const _rate = new Map();
function overRate(who, now) {
  const k = who.tokenId || who.authId;
  const mine = (_rate.get(k) || []).filter((t) => now - t < 60000);
  if (mine.length >= RATE_PER_MIN) { _rate.set(k, mine); return true; }
  mine.push(now); _rate.set(k, mine);
  if (_rate.size > 2000) _rate.clear();
  return false;
}

function noteUse(who, deps) {
  who.calls = (who.calls || 0) + 1;
  deps.updateRows('mcp_tokens', `id=eq.${who.tokenId}`, { last_used_at: new Date(deps.now()).toISOString(), calls: who.calls }).catch(() => {});
}

/* ---------- MCP (JSON-RPC 2.0) ---------- */

// Settings Margyn changes by being asked (settingsTools.js, 6 Dec 2026). Not cant_do_yet: that is for Margyn's own chat.
const MCP_SETTINGS = ['change_my_updates', 'mute_update_topic', 'remember_this', 'forget_this', 'my_settings'];
function settingsList(settingsTools) {
  return settingsTools ? settingsTools.TOOLS.filter((t) => MCP_SETTINGS.includes(t.name)) : [];
}
function toolList(booksTools, mcpTools, settingsTools) {
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const setting = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return booksTools.TOOLS.map((t) => ({
    name: t.name, title: TITLES[t.name] || t.name, description: t.description, inputSchema: t.input_schema,
    annotations: { title: TITLES[t.name] || t.name, ...read }
  })).concat(mcpTools.TOOLS.map((t) => ({
    name: t.name, title: t.title, description: t.description, inputSchema: t.input_schema,
    annotations: { title: t.title, ...read, ...(t.annotations || {}) }
  }))).concat(settingsList(settingsTools).map((t) => ({
    name: t.name, title: TITLES[t.name] || t.name, description: t.description, inputSchema: t.input_schema,
    annotations: { title: TITLES[t.name] || t.name, ...(t.name === 'my_settings' ? read : setting) }
  })));
}

async function companyLine(who, deps) {
  try {
    const rows = await deps.selectRows('profiles', `select=company_name&id=eq.${who.accountId}&limit=1`);
    const n = rows[0] && rows[0].company_name;
    return n ? ` These are the books of ${String(n).slice(0, 120)}.` : '';
  } catch (e) { return ''; }
}

async function rpc(msg, who, deps) {
  const id = msg && Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : undefined;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return err(-32600, 'Invalid request');
  if (id === undefined) return null;   // a notification (initialized, cancelled): nothing to say back
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: 'margyn', title: 'Margyn', version: VERSION },
        instructions: INSTRUCTIONS + (await companyLine(who, deps))
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: toolList(deps.booksTools, deps.mcpTools, deps.settingsTools) });
    case 'resources/list': return ok({ resources: [] });
    case 'prompts/list': return ok({ prompts: deps.mcpTools.promptList() });
    case 'prompts/get': {
      const g = deps.mcpTools.promptGet(p.name, p.arguments);
      return g ? ok(g) : err(-32602, 'Unknown prompt: ' + String(p.name));
    }
    case 'tools/call': {
      const name = p.name, args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
      const isBooks = typeof name === 'string' && deps.booksTools.TOOLS.some((t) => t.name === name);
      const isMore = typeof name === 'string' && deps.mcpTools.NAMES.has(name);
      const isSetting = typeof name === 'string' && settingsList(deps.settingsTools).some((t) => t.name === name);
      if (!isBooks && !isMore && !isSetting) return err(-32602, 'Unknown tool: ' + String(name));
      if (overRate(who, deps.now())) return ok({ content: [{ type: 'text', text: 'Too many requests to Margyn in the last minute. Wait a minute and try again.' }], isError: true });
      noteUse(who, deps);
      const asWho = () => ({ accountId: who.accountId, key: who.perms ? 'login:' + who.authId : 'owner', owner: !who.perms || !!who.perms.edit || (Array.isArray(who.perms) && who.perms.includes('edit')), memberId: null });
      const out = isBooks ? await deps.booksTools.exec(name, args, who.accountId, who.perms)
        : isSetting ? await deps.settingsTools.exec(name, args, asWho(), { surface: 'claude_connector' })
        : await deps.mcpTools.exec(name, args, who, deps);
      let text = JSON.stringify(out);
      if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + ' …[cut short: ask for fewer rows or a shorter period]';
      const bad = !!(out && out.error);
      return ok({ content: [{ type: 'text', text }], isError: bad });
    }
    default:
      return err(-32601, 'Method not found: ' + msg.method);
  }
}

async function mcp(req, res, deps) {
  if (req.method === 'GET' || req.method === 'DELETE') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'POST JSON-RPC to this address. (No event stream: every answer comes back on the POST.)' });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  const who = await whoFor(req, deps);
  if (!who) {
    res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource", scope="${SCOPE}"`);
    return send(res, 401, { error: 'invalid_token', error_description: 'Connect Margyn in Claude and sign in.' });
  }
  const body = bodyOf(req);
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => rpc(m, who, deps)))).filter(Boolean);
    if (!out.length) { res.status(202).end(); return; }
    return send(res, 200, out);
  }
  if (!body || typeof body !== 'object' || !Object.keys(body).length) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  const out = await rpc(body, who, deps);
  if (!out) { res.status(202).end(); return; }
  return send(res, 200, out);
}

/* ---------- the owner's own list of Claude connections ---------- */

async function connections(req, res, deps) {
  const user = await deps.getUserFromRequest(req).catch(() => null);
  if (!user || !user.id) return send(res, 401, { error: 'Sign in to Margyn first.' });
  const me = user.auth_id || user.id;
  if (req.method === 'POST') {
    const b = bodyOf(req);
    if (b.op !== 'remove' || !/^[0-9a-f-]{36}$/i.test(String(b.id || ''))) return send(res, 400, { error: 'op remove with an id' });
    await deps.updateRows('mcp_tokens', `id=eq.${b.id}&auth_id=eq.${me}`, { revoked_at: new Date(deps.now()).toISOString() });
    _keys.clear();
    return send(res, 200, { ok: true });
  }
  const rows = await deps.selectRows('mcp_tokens',
    `select=id,account_id,client_name,created_at,last_used_at,calls&auth_id=eq.${me}&revoked_at=is.null&order=created_at.desc&limit=50`).catch(() => null);
  if (rows === null) return send(res, 200, { ready: false, connections: [] });
  return send(res, 200, { ready: true, connections: rows });
}

/* ---------- router ---------- */

function defaultDeps(o) {
  const sb = require('./supabaseRest');
  return Object.assign({
    getUserFromRequest: sb.getUserFromRequest, selectRows: sb.selectRows, insertRows: sb.insertRows, updateRows: sb.updateRows,
    now: () => Date.now(),
    booksTools: o.booksTools || require('./booksTools'),
    mcpTools: o.mcpTools || require('./mcpTools'),
    settingsTools: o.settingsTools === undefined ? require('./settingsTools') : o.settingsTools,
    marginActions: o.marginActions || require('./marginActions'),
    connectedBooks: o.connectedBooks || require('./booksSource').connectedBooks,
    channelHealthForAccount: o.channelHealthForAccount || require('./channelHealth').channelHealthForAccount
  }, o);
}

const ACTIONS = new Set(['mcp', 'oauth-resource', 'oauth-meta', 'oauth-register', 'oauth-token', 'oauth-client', 'oauth-approve', 'mcp-connections']);
function handles(action) { return ACTIONS.has(String(action || '')); }

async function handle(req, res, deps) {
  deps = defaultDeps(deps || {});
  cors(res);
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  const action = String((req.query && req.query.action) || '');
  try {
    if (action === 'mcp') return await mcp(req, res, deps);
    if (action === 'oauth-resource') return resourceMeta(req, res);
    if (action === 'oauth-meta') return serverMeta(req, res);
    if (action === 'oauth-register') return req.method === 'POST' ? register(req, res) : send(res, 405, { error: 'POST' });
    if (action === 'oauth-token') return req.method === 'POST' ? await token(req, res, deps) : send(res, 405, { error: 'POST' });
    if (action === 'oauth-client') return clientInfo(req, res);
    if (action === 'oauth-approve') return req.method === 'POST' ? await approve(req, res, deps) : send(res, 405, { error: 'POST' });
    if (action === 'mcp-connections') return await connections(req, res, deps);
  } catch (e) {
    console.error('[mcp] ' + action + ' failed:', e.message);
    return send(res, 500, { error: 'Something went wrong on Margyn\'s side. Try again in a moment.' });
  }
  return send(res, 404, { error: 'Not found' });
}

module.exports = { handle, handles, _test: { sign, unsign, goodRedirect, sameRedirect, readClient, toolList, rpc, _keys, _rate, overRate, RATE_PER_MIN } };
