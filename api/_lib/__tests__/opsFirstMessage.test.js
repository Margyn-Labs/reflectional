/** Run: node api/_lib/__tests__/opsFirstMessage.test.js — Ops "Send first message now": founder only, one account. No network. */
process.env.SUPABASE_URL = 'https://x.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'k'; process.env.OPS_ADMIN_SECRET = 's3';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', N = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
const DB = {
  tally_installs: [{ user_id: A, created_at: ago(60) }, { user_id: B, created_at: ago(1) }, { user_id: C, created_at: ago(1) }, { user_id: N, created_at: ago(1) }],
  profiles: [{ id: A, company_name: 'Old', whatsapp_phone: '919800000001' }, { id: B, company_name: 'New', whatsapp_phone: '919800000002' }, { id: C, company_name: 'New, messaged', whatsapp_phone: '919800000003' }, { id: N, company_name: 'New, no number' }],
  wa_deliveries: [{ message_id: 'm', to_phone: '919800000003' }]
};
global.fetch = async (url) => {
  const u = new URL(url), t = u.pathname.split('/').pop();
  let rows = DB[t] || [];
  const ph = u.searchParams.get('to_phone'); if (ph) rows = rows.filter((r) => 'eq.' + r.to_phone === ph);
  const body = JSON.stringify(rows);
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(body), text: async () => body };
};
const W = require('../margynWatch');
const calls = []; W.helloOwner = async (id) => { calls.push(id); return id === B ? { sent: true, via: 'template', message_id: 'secret' } : { sent: false, reason: 'already in touch' }; };
const ops = require('../../ops');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + ' :: ' + JSON.stringify(d))); };
const call = async (method, query, body, secret) => {
  const r = { code: 0, body: null }, res = { setHeader() {}, status(c) { r.code = c; return res; }, json(b) { r.body = b; return res; } };
  await ops({ method, query, body, headers: secret ? { 'x-ops-secret': secret } : {} }, res); return r;
};
(async () => {
  let r = await call('POST', { action: 'first-message' }, { account_id: B });
  check('not the founder: 404, nothing sent', r.code === 404 && !calls.length, r);
  r = await call('GET', { action: 'first-message', account_id: B }, null, 's3');
  check('a link can never send', r.code === 404 && !calls.length, r);
  r = await call('POST', { action: 'first-message' }, { account_id: 'all' }, 's3');
  check('needs one real account id', r.code === 400 && !calls.length, r);
  r = await call('POST', { action: 'first-message' }, { account_id: B }, 's3');
  check('sends to that one account only', r.code === 200 && r.body.sent === true && calls.join() === B, { r, calls });
  r = await call('POST', { action: 'first-message' }, { account_id: C }, 's3');
  check('says why when it can\'t', r.code === 200 && r.body.sent === false && r.body.reason === 'already in touch', r);
  r = await call('GET', { action: 'watch-log' }, null, 's3');
  const due = ((r.body && r.body.accounts) || []).filter((a) => a.first_message_due).map((a) => a.user_id);
  check('the button shows only for a new account with a number that was never messaged', r.code === 200 && due.join() === B, r.body);
  console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1);
})();
