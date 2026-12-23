/** Run: node api/_lib/__tests__/insertOncePerKey.test.js — a save never sends the same row twice. No network. */
process.env.SUPABASE_URL = 'https://x.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
let body = null;
global.fetch = async (u, o) => { body = JSON.parse(o.body); return { ok: true, status: 201, json: async () => body, text: async () => '' }; };
const { insertRows } = require('../supabaseRest');
let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + ' :: ' + JSON.stringify(body))); };
(async () => {
  const up = { onConflict: 'user_id,pair,match_key', merge: true };
  await insertRows('recon_findings', [{ user_id: 'a', pair: 'p', match_key: '1', v: 1 }, { user_id: 'a', pair: 'p', match_key: '2', v: 2 }, { user_id: 'a', pair: 'p', match_key: '1', v: 3 }], up);
  check('same key twice: sent once, the later copy, order kept', body.length === 2 && body[0].v === 3 && body[1].v === 2);
  await insertRows('t', [{ user_id: 'a', pair: 'p,1', match_key: 'x' }, { user_id: 'a', pair: 'p', match_key: '1,x' }], up);
  check('different keys that look alike when joined are both kept', body.length === 2);
  await insertRows('t', [{ user_id: 'a', pair: null, match_key: '1' }, { user_id: 'a', pair: null, match_key: '1' }], up);
  check('an empty key column never clashes: both kept', body.length === 2);
  await insertRows('t', [{ id: 1 }, { id: 1 }]);
  check('a plain insert is untouched', body.length === 2);
  await insertRows('t', [{ k: 1 }, { k: 1 }], { onConflict: 'k' });
  check('"ignore duplicates" is untouched (Postgres allows it)', body.length === 2);
  console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1);
})();
