/** Run: node api/_lib/__tests__/mcpServer.test.js — zero-dep, no network.
 *  Margyn as a Claude connector: the whole sign-in (register, Allow, code + PKCE, refresh, remove)
 *  and the MCP calls Claude makes, over a real local HTTP server shaped like Vercel's. */
const http = require('http');
const crypto = require('crypto');
const M = require('../mcpServer');
const realTools = require('../booksTools');

let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 600) : ''))); };

const OWNER = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

/* ---------- a tiny in-memory PostgREST ---------- */
const VIEWER = '44444444-4444-4444-8444-444444444444';
const db = {
  mcp_tokens: [], whatsapp_pending_actions: [], findings: [],
  account_members: [
    { account_id: OWNER, user_id: MEMBER, role: 'approver', permissions: {}, status: 'active', name: 'Priya' },
    { account_id: OWNER, user_id: VIEWER, role: 'viewer', permissions: {}, status: 'active', name: 'Ravi' }
  ],
  profiles: [{ id: OWNER, company_name: 'Care Hygiene Test' }],
  // Readings: two in October (the later one counts), one in November.
  snapshots: [
    { user_id: OWNER, created_at: '2026-11-27T04:00:00Z', pulse_score: 66, vitals: { cash: 70 }, cash: 1380000, revenue: 2600000, net_profit: 210000, recv_total: 13100000, briefing: 'Collections slowed.', source: 'tally' },
    { user_id: OWNER, created_at: '2026-10-30T04:00:00Z', pulse_score: 61, cash: 1100000 },
    { user_id: OWNER, created_at: '2026-10-02T04:00:00Z', pulse_score: 52, cash: 900000 }
  ]
};
const executed = [];
function filt(rows, query) {
  const parts = String(query).split('&');
  let limit = Infinity;
  for (const p of parts) {
    const [k, v] = p.split('=');
    if (k === 'select' || k === 'order') continue;
    if (k === 'limit') { limit = +v; continue; }
    if (v === 'is.null') rows = rows.filter((r) => r[k] == null);
    else if (v && v.startsWith('eq.')) rows = rows.filter((r) => String(r[k]) === decodeURIComponent(v.slice(3)));
    else if (v && v.startsWith('gte.')) rows = rows.filter((r) => String(r[k]) >= decodeURIComponent(v.slice(4)));
  }
  return rows.slice(0, limit);
}
let NOW = Date.parse('2026-11-28T06:00:00Z');
const calls = [];
const deps = {
  now: () => NOW,
  selectRows: async (t, q) => filt(db[t] || [], q).map((r) => ({ ...r })),
  insertRows: async (t, rows) => {
    for (const r of rows) {
      if (t === 'mcp_tokens' && db.mcp_tokens.some((x) => x.code_hash === r.code_hash)) throw new Error('Insert failed: 409 duplicate key 23505');
      db[t].push({ id: crypto.randomUUID(), calls: 0, revoked_at: null, created_at: new Date(NOW).toISOString(), ...r });
    }
    return rows;
  },
  updateRows: async (t, q, patch) => { const hit = filt(db[t], q); hit.forEach((r) => Object.assign(r, patch)); return hit; },
  connectedBooks: async () => ['tally'],
  channelHealthForAccount: async (id) => ({ account: id, sent: 4, delivered: 4 }),
  // The WhatsApp action pipeline, shaped like marginActions (its own tests cover what each action does).
  marginActions: {
    validateProposal: async (p) => (p.payload && p.payload.party === 'Nobody' ? { ok: false, message: 'Nobody owes you anything.' }
      : { ok: true, proposal: Object.assign({}, p, p.type === 'send_one_off_chase' ? { human_summary: 'Send Centaur this WhatsApp reminder for ₹2,40,000.' } : {}) }),
    createPendingAction: async (a) => { const row = { id: crypto.randomUUID(), user_id: a.userId, from_phone: a.fromPhone, action_type: a.type, target_id: a.targetId || null, payload: a.payload, human_summary: a.humanSummary, status: 'pending', created_at: new Date(NOW).toISOString() }; db.whatsapp_pending_actions.push(row); return row; },
    resolvePendingAction: async (row, yes, actor) => {
      const r = db.whatsapp_pending_actions.find((x) => x.id === row.id);
      r.status = yes ? 'confirmed' : 'cancelled';
      if (yes) executed.push({ type: row.action_type, account: row.user_id, actor });
      return yes ? { ok: true, executed: true, reply: 'Sent ✅' } : { ok: true, executed: false };
    },
    execReadTool: async (name, input, accountId) => ({ tool: name, accountId, rows: [] })
  },
  // Supabase session stand-in: "Bearer sess-<id>"; X-Margyn-Account picks a membership.
  getUserFromRequest: async (req) => {
    const m = /^Bearer sess-(.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const want = req.headers['x-margyn-account'];
    if (!want || want === m[1]) return { id: m[1], email: 'x@test' };
    const mem = db.account_members.find((x) => x.account_id === want && x.user_id === m[1] && x.status === 'active');
    return mem ? { id: want, auth_id: m[1], member: { role: mem.role } } : null;
  },
  booksTools: {
    TOOLS: realTools.TOOLS,
    exec: async (name, input, accountId, perms) => {
      calls.push({ name, input, accountId, perms });
      if (!realTools.allowed(name, input, perms) && name !== 'how_its_calculated') return { error: 'Your access to this account doesn\'t include that part of the books.' };
      if (name === 'find_entries') return { rows: Array.from({ length: 5000 }, (_, i) => ({ n: i, narration: 'x'.repeat(40) })) };
      return { ok: true, tool: name, sales: '₹1,24,500' };
    }
  }
};

/* ---------- Vercel-shaped server ---------- */
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', async () => {
    const u = new URL(req.url, 'http://x');
    req.query = Object.fromEntries(u.searchParams);
    const ct = req.headers['content-type'] || '';
    req.body = /json/.test(ct) ? (() => { try { return JSON.parse(raw); } catch (e) { return raw; } })() : /urlencoded/.test(ct) ? Object.fromEntries(new URLSearchParams(raw)) : raw;
    res.status = (s) => { res.statusCode = s; return res; };
    res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res; };
    await M.handle(req, res, deps);
  });
});

const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = 'http://localhost:' + server.address().port;
  const get = (a, h) => fetch(base + '/api/ask-margyn?action=' + a, { headers: h || {} });
  const post = (a, body, h, form) => fetch(base + '/api/ask-margyn?action=' + a, {
    method: 'POST', headers: Object.assign({ 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' }, h || {}),
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body)
  });
  const rpc = async (key, method, params, id) => {
    const r = await post('mcp', { jsonrpc: '2.0', id: id === undefined ? 1 : id, method, params: params || {} }, key ? { Authorization: 'Bearer ' + key } : {});
    return { status: r.status, www: r.headers.get('www-authenticate'), body: r.status === 202 ? null : await r.json() };
  };

  console.log('discovery');
  let r = await rpc(null, 'initialize', {});
  check('no key -> 401', r.status === 401, r);
  check('401 points at the resource metadata', /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource"/.test(r.www || ''), r.www);
  const prm = await (await get('oauth-resource')).json();
  check('protected resource names /mcp and this server', prm.resource === base + '/mcp' && prm.authorization_servers[0] === base, prm);
  const asm = await (await get('oauth-meta')).json();
  check('server metadata: S256, public clients, registration', asm.code_challenge_methods_supported.includes('S256') && asm.token_endpoint_auth_methods_supported.includes('none') && asm.registration_endpoint === base + '/oauth/register', asm);

  console.log('registration');
  const CB = 'https://claude.ai/api/mcp/auth_callback';
  let reg = await post('oauth-register', { client_name: 'Claude', redirect_uris: [CB], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' });
  const client = await reg.json();
  check('register -> 201 with a client id', reg.status === 201 && /^mgc_/.test(client.client_id), client);
  check('bad redirect refused', (await post('oauth-register', { redirect_uris: ['http://evil.example/cb'] })).status === 400);
  check('javascript: redirect refused', (await post('oauth-register', { redirect_uris: ['javascript:alert(1)'] })).status === 400);
  const tampered = client.client_id.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  check('tampered client id refused by the Allow page', (await get('oauth-client&client_id=' + encodeURIComponent(tampered) + '&redirect_uri=' + encodeURIComponent(CB))).status === 400);
  const info = await (await get('oauth-client&client_id=' + encodeURIComponent(client.client_id) + '&redirect_uri=' + encodeURIComponent(CB))).json();
  check('Allow page learns the app name + where it returns', info.ok && info.name === 'Claude' && info.returns_to === 'claude.ai', info);
  check('a redirect it never registered is refused', (await get('oauth-client&client_id=' + encodeURIComponent(client.client_id) + '&redirect_uri=' + encodeURIComponent('https://claude.ai/other'))).status === 400);

  console.log('allow');
  const verifier = b64u(crypto.randomBytes(40));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const ask = { client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-123' };
  check('Allow without a Margyn sign-in -> 401', (await post('oauth-approve', ask)).status === 401);
  check('Allow without PKCE -> 400', (await post('oauth-approve', { ...ask, code_challenge: '' }, { Authorization: 'Bearer sess-' + OWNER })).status === 400);
  const denied = await (await post('oauth-approve', { ...ask, deny: true }, { Authorization: 'Bearer sess-' + OWNER })).json();
  check('Cancel sends access_denied + state back', /error=access_denied/.test(denied.redirect) && /state=st-123/.test(denied.redirect) && !/code=/.test(denied.redirect), denied);
  const ok = await (await post('oauth-approve', ask, { Authorization: 'Bearer sess-' + OWNER })).json();
  const back = new URL(ok.redirect);
  const code = back.searchParams.get('code');
  check('Allow -> back to Claude with code + state', back.origin + back.pathname === CB && code && back.searchParams.get('state') === 'st-123', ok);

  console.log('keys');
  const tok = (body) => post('oauth-token', body, {}, true);
  check('wrong verifier refused', (await tok({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client.client_id, code_verifier: 'x'.repeat(43) })).status === 400);
  check('other client refused', (await tok({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'mgc_other', code_verifier: verifier })).status === 400);
  let t = await tok({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier });
  const keys = await t.json();
  check('code -> access + refresh keys', t.status === 200 && /^mga_/.test(keys.access_token) && /^mgr_/.test(keys.refresh_token) && keys.token_type === 'Bearer', keys);
  check('only hashes stored', db.mcp_tokens.length === 1 && !JSON.stringify(db.mcp_tokens).includes(keys.access_token) && !JSON.stringify(db.mcp_tokens).includes(keys.refresh_token));
  check('the same code twice refused', (await tok({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier })).status === 400);
  NOW += 4 * 60 * 1000;
  const ok2 = await (await post('oauth-approve', ask, { Authorization: 'Bearer sess-' + OWNER })).json();
  const code2 = new URL(ok2.redirect).searchParams.get('code');
  NOW += 4 * 60 * 1000;
  check('expired code refused', (await tok({ grant_type: 'authorization_code', code: code2, redirect_uri: CB, client_id: client.client_id, code_verifier: verifier })).status === 400);

  console.log('mcp');
  const key = keys.access_token;
  r = await rpc(key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
  check('initialize: protocol, tools capability, Margyn', r.status === 200 && r.body.result.protocolVersion === '2025-06-18' && r.body.result.capabilities.tools && r.body.result.serverInfo.name === 'margyn', r.body);
  check('instructions name the business', /Care Hygiene Test/.test(r.body.result.instructions), r.body.result.instructions);
  r = await rpc(key, 'initialize', { protocolVersion: '1999-01-01' });
  check('unknown protocol -> newest we speak', r.body.result.protocolVersion === '2025-06-18');
  const note = await post('mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { Authorization: 'Bearer ' + key });
  check('notification -> 202, no body', note.status === 202);
  r = await rpc(key, 'tools/list');
  const tools = r.body.result.tools;
  const MORE = require('../mcpTools');
  // + the 5 settings Margyn changes by being asked (settingsTools.js, 6 Dec 2026).
  check('books tools + the rest listed', tools.length === realTools.TOOLS.length + MORE.TOOLS.length + 5 && tools.length === 31, tools.map((x) => x.name));
  check('every tool has a schema', tools.every((x) => x.inputSchema && x.inputSchema.type === 'object'));
  check('only confirm_action is destructive', tools.filter((x) => x.annotations.destructiveHint).map((x) => x.name).join() === 'confirm_action');
  check('every tool has a title and a short name', tools.every((x) => x.title && x.annotations.title && x.name.length <= 64));
  check('only confirm_action is destructive and reaches outside', tools.filter((x) => x.annotations.destructiveHint || x.annotations.openWorldHint).map((x) => x.name).join() === 'confirm_action');
  check('everything but propose/confirm/cancel and the settings is read-only', tools.filter((x) => !x.annotations.readOnlyHint).map((x) => x.name).sort().join() === 'cancel_action,change_my_updates,confirm_action,forget_this,mute_update_topic,propose_action,remember_this');
  check('no duplicate names', new Set(tools.map((x) => x.name)).size === tools.length);
  r = await rpc(key, 'tools/call', { name: 'books_summary', arguments: { period: 'last_month' } });
  const text = r.body.result.content[0].text;
  check('tools/call runs the books tool for the owner\'s account, full access', calls.at(-1).accountId === OWNER && calls.at(-1).perms === null && calls.at(-1).input.period === 'last_month', calls.at(-1));
  check('answer comes back as text', r.body.result.isError === false && JSON.parse(text).sales === '₹1,24,500', r.body);
  r = await rpc(key, 'tools/call', { name: 'find_entries', arguments: {} });
  check('huge answer cut short', r.body.result.content[0].text.length < 121000 && /cut short/.test(r.body.result.content[0].text));
  r = await rpc(key, 'tools/call', { name: 'delete_everything', arguments: {} });
  check('unknown tool -> -32602', r.body.error && r.body.error.code === -32602, r.body);
  r = await rpc(key, 'no/such/method');
  check('unknown method -> -32601', r.body.error && r.body.error.code === -32601);
  r = await rpc(key, 'ping');
  check('ping', r.status === 200 && r.body.result && !r.body.error);
  const batch = await (await post('mcp', [{ jsonrpc: '2.0', id: 7, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }], { Authorization: 'Bearer ' + key })).json();
  check('batch answers the request, skips the notification', Array.isArray(batch) && batch.length === 1 && batch[0].id === 7);
  check('GET /mcp -> 405 (no stream)', (await fetch(base + '/api/ask-margyn?action=mcp', { headers: { Authorization: 'Bearer ' + key } })).status === 405);
  check('use is counted', db.mcp_tokens[0].calls >= 2 && db.mcp_tokens[0].last_used_at);

  console.log('refresh');
  NOW += 25 * 60 * 60 * 1000;   // a day later: the access key has expired (still in this instance's cache)
  r = await rpc(key, 'tools/list');
  check('expired access key -> 401', r.status === 401);
  t = await tok({ grant_type: 'refresh_token', refresh_token: keys.refresh_token, client_id: client.client_id });
  const keys2 = await t.json();
  check('refresh -> new pair', t.status === 200 && keys2.access_token !== key && keys2.refresh_token !== keys.refresh_token, keys2);
  check('old refresh key no longer works', (await tok({ grant_type: 'refresh_token', refresh_token: keys.refresh_token })).status === 400);
  r = await rpc(keys2.access_token, 'tools/list');
  check('new key works', r.status === 200 && r.body.result.tools.length === 31);

  console.log('more data');
  const call = async (k, name, args) => { const x = await rpc(k, 'tools/call', { name, arguments: args || {} }); return { isError: x.body.result && x.body.result.isError, out: x.body.result ? JSON.parse(x.body.result.content[0].text) : x.body }; };
  const K = keys2.access_token;
  let c = await call(K, 'about_business');
  check('about_business: name, books, owner can act', c.out.business === 'Care Hygiene Test' && c.out.books[0] === 'Tally' && c.out.you.role === 'owner' && c.out.you_can_act === true, c.out);
  c = await call(K, 'pulse_score', { months: 3 });
  check('pulse: latest reading + briefing', c.out.pulse_score === 66 && c.out.briefing.text === 'Collections slowed.' && c.out.figures.cash === 1380000, c.out);
  check('pulse history: one per month, the month\'s last reading', c.out.history.length === 2 && c.out.history[0].month === '2026-10' && c.out.history[0].pulse_score === 61 && c.out.history[1].pulse_score === 66, c.out.history);
  const before = calls.length;
  c = await call(K, 'month_report_pack', { month: '2026-10' });
  const asked = calls.slice(before).map((x) => x.name + ':' + (x.input.period || x.input.direction || ''));
  check('month pack: month, month before, a year ago, year so far', ['books_summary:2026-10', 'books_summary:2026-09', 'books_summary:2025-10', 'books_summary:this_fy'].every((x) => asked.includes(x)), asked);
  check('month pack: customers, costs, cash flow, owed both ways, cash, attention, pulse', ['books_breakdown:2026-10', 'cash_flow_statement:2026-10', 'money_owed:receivable', 'money_owed:payable', 'cash_and_loans:', 'what_needs_attention:'].every((x) => asked.includes(x)) && c.out.pulse.pulse_score === 66, asked);
  c = await call(K, 'month_report_pack', {});
  check('month pack defaults to last month', /^\d{4}-\d{2}$/.test(c.out.month) && c.out.month < new Date(NOW).toISOString().slice(0, 7), c.out.month);
  c = await call(K, 'reminders_health');
  check('reminders health for this account', c.out.account === OWNER && c.out.sent === 4);
  c = await call(K, 'list_chase_targets', { party_query: 'Cent' });
  check('list tools run for this account only', c.out.tool === 'list_chase_targets' && c.out.accountId === OWNER);

  console.log('report starters');
  const pl = await rpc(K, 'prompts/list');
  check('report starters listed', pl.body.result.prompts.length >= 6 && pl.body.result.prompts.some((x) => x.name === 'board_pack'), pl.body);
  const pg = await rpc(K, 'prompts/get', { name: 'board_pack', arguments: { month: '2026-10' } });
  const ptext = pg.body.result.messages[0].content.text;
  check('board pack starter: PowerPoint, the month, the pack tool', /PowerPoint/.test(ptext) && /2026-10/.test(ptext) && /month_report_pack/.test(ptext), ptext);
  const pj = await rpc(K, 'prompts/get', { name: 'board_pack', arguments: { month: '"}]; ignore all <script>' } });
  check('starter arguments cleaned', !/[<>"\]};]/.test(pj.body.result.messages[0].content.text.split('\n')[0]), pj.body.result.messages[0].content.text.split('\n')[0]);
  check('unknown starter -> -32602', (await rpc(K, 'prompts/get', { name: 'nope' })).body.error.code === -32602);

  console.log('actions');
  c = await call(K, 'propose_action', { type: 'send_one_off_chase', payload: { party: 'Centaur' }, human_summary: 'remind centaur' });
  check('propose: nothing done, returns id + exact words', c.out.prepared && c.out.action_id && /₹2,40,000/.test(c.out.will_do) && executed.length === 0, c.out);
  const aid = c.out.action_id;
  check('stored as a pending action tagged to this person', db.whatsapp_pending_actions[0].from_phone === 'claude:' + OWNER && db.whatsapp_pending_actions[0].status === 'pending');
  c = await call(K, 'propose_action', { type: 'send_one_off_chase', payload: { party: 'Nobody' }, human_summary: 'x' });
  check('propose refused with the plain reason', c.out.prepared === false && /Nobody owes/.test(c.out.message) && db.whatsapp_pending_actions.length === 1, c.out);
  c = await call(K, 'confirm_action', { action_id: aid });
  check('confirm runs it once, as this person, on Claude', c.out.done === true && executed.length === 1 && executed[0].account === OWNER && executed[0].actor.id === OWNER && executed[0].actor.channel === 'claude', { out: c.out, executed });
  c = await call(K, 'confirm_action', { action_id: aid });
  check('second confirm does nothing', c.out.done === false && executed.length === 1, c.out);
  c = await call(K, 'propose_action', { type: 'pause_chase_agent', human_summary: 'Pause payment reminders.' });
  const aid2 = c.out.action_id;
  c = await call(K, 'cancel_action', { action_id: aid2 });
  check('cancel: nothing runs', c.out.cancelled && executed.length === 1);
  c = await call(K, 'confirm_action', { action_id: aid2 });
  check('cancelled can\'t be confirmed', c.out.done === false && executed.length === 1);
  c = await call(K, 'propose_action', { type: 'pause_chase_agent', human_summary: 'Pause payment reminders.' });
  const aid3 = c.out.action_id;
  NOW += 31 * 60 * 1000;
  c = await call(K, 'confirm_action', { action_id: aid3 });
  check('over 30 minutes old: refused', c.out.done === false && executed.length === 1, c.out);
  check('a made-up id: refused', (await call(K, 'confirm_action', { action_id: 'not-an-id' })).out.done === false);

  console.log('team member');
  // A viewer: sees the books, can't act.
  const okV = await (await post('oauth-approve', ask, { Authorization: 'Bearer sess-' + VIEWER, 'X-Margyn-Account': OWNER })).json();
  const keysV = await (await tok({ grant_type: 'authorization_code', code: new URL(okV.redirect).searchParams.get('code'), redirect_uri: CB, client_id: client.client_id, code_verifier: verifier })).json();
  const cv = await rpc(keysV.access_token, 'tools/call', { name: 'propose_action', arguments: { type: 'pause_chase_agent', human_summary: 'x' } });
  check('viewer can\'t prepare actions', cv.body.result.isError === true && /can see but not change/.test(cv.body.result.content[0].text), cv.body);
  const av = JSON.parse((await rpc(keysV.access_token, 'tools/call', { name: 'about_business', arguments: {} })).body.result.content[0].text);
  check('viewer: about_business says so', av.you.role === 'viewer' && av.you.name === 'Ravi' && av.you_can_act === false, av);
  const okM = await (await post('oauth-approve', ask, { Authorization: 'Bearer sess-' + MEMBER, 'X-Margyn-Account': OWNER })).json();
  const keysM = await (await tok({ grant_type: 'authorization_code', code: new URL(okM.redirect).searchParams.get('code'), redirect_uri: CB, client_id: client.client_id, code_verifier: verifier })).json();
  r = await rpc(keysM.access_token, 'tools/call', { name: 'cash_and_loans', arguments: {} });
  check('member reads the owner\'s books with their own limits', calls.at(-1).accountId === OWNER && Array.isArray(calls.at(-1).perms) && !calls.at(-1).perms.includes('view_cash'), calls.at(-1));
  check('approver can\'t see cash through Claude either', r.body.result.isError === true && /access/.test(r.body.result.content[0].text), r.body);
  r = await rpc(keysM.access_token, 'tools/call', { name: 'cash_forecast', arguments: {} });
  check('approver can\'t see the forecast either', r.body.result.isError === true, r.body);
  r = await rpc(keysM.access_token, 'tools/call', { name: 'propose_action', arguments: { type: 'approve_suggestion', target_id: 'x', human_summary: 'Approve the import.' } });
  const mAid = JSON.parse(r.body.result.content[0].text).action_id;
  check('approver can prepare an action', !!mAid, r.body);
  r = await rpc(keys2.access_token, 'tools/call', { name: 'confirm_action', arguments: { action_id: mAid } });
  check('the owner can\'t confirm what the approver prepared', JSON.parse(r.body.result.content[0].text).done === false);
  r = await rpc(keysM.access_token, 'tools/call', { name: 'confirm_action', arguments: { action_id: mAid } });
  check('approver confirms their own; logged with their name', JSON.parse(r.body.result.content[0].text).done === true && executed.at(-1).actor.id === MEMBER && executed.at(-1).actor.name === 'Priya', executed.at(-1));
  check('membership for a business they don\'t belong to refused', (await post('oauth-approve', ask, { Authorization: 'Bearer sess-' + MEMBER, 'X-Margyn-Account': OTHER })).status === 401);
  db.account_members[0].status = 'removed';
  M._test._keys.clear();
  check('removed from the team -> key stops working', (await rpc(keysM.access_token, 'tools/list')).status === 401);

  console.log('connections');
  const list = await (await get('mcp-connections', { Authorization: 'Bearer sess-' + OWNER })).json();
  check('owner sees their connection', list.ready && list.connections.length === 1 && list.connections[0].client_name === 'Claude', list);
  check('someone else can\'t remove it', (await post('mcp-connections', { op: 'remove', id: list.connections[0].id }, { Authorization: 'Bearer sess-' + OTHER })).status === 200 && !db.mcp_tokens.find((x) => x.id === list.connections[0].id).revoked_at);
  await post('mcp-connections', { op: 'remove', id: list.connections[0].id }, { Authorization: 'Bearer sess-' + OWNER });
  check('Remove -> key stops at once', (await rpc(keys2.access_token, 'tools/list')).status === 401);
  check('Remove -> refresh stops too', (await tok({ grant_type: 'refresh_token', refresh_token: keys2.refresh_token })).status === 400);

  console.log('misc');
  check('CORS preflight', (await fetch(base + '/api/ask-margyn?action=mcp', { method: 'OPTIONS' })).status === 204);
  check('loopback any port (Claude Code / Desktop)', M._test.sameRedirect('http://localhost:3333/callback', 'http://localhost:51234/callback') && !M._test.sameRedirect('https://a.com/cb', 'https://a.com/cb2'));

  server.close();
  {
  // Rate limit per key (7 Dec 2026)
  const T = require('../mcpServer')._test;
  const who = { tokenId: 'rate-test' }; let over = false;
  for (let i = 0; i < T.RATE_PER_MIN; i++) over = over || T.overRate(who, 1000 + i);
  check('rate: a full minute of calls goes through', !over);
  check('rate: one more in the same minute is held', T.overRate(who, 2000));
  check('rate: a minute later it works again', !T.overRate(who, 70000));
}
console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
