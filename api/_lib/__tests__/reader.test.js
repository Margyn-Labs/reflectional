/** Run: node api/_lib/__tests__/reader.test.js
 * Margyn understands messages in any words (6 Dec 2026, PLAN-FREEFORM-MARGYN-2026-12-06.md):
 * the AI reader and the old word rules decide together (reader.js), customer replies to reminders (chaseEngine),
 * the settings Margyn changes by being asked (settingsTools.js), and Watch honouring them. Network stubbed. */
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.ANTHROPIC_API_KEY = 'test';
process.env.WA_BURST_MS = '0';
let pass = 0, fail = 0;
const check = (n, c, extra) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (extra !== undefined ? '  :: ' + JSON.stringify(extra) : ''))); };

// ---- stubbed network: a tiny in-memory Supabase + Anthropic queue ----
const DB = { profiles: [], business_stakeholders: [], reader_log: [], whatsapp_conversations: [], whatsapp_pending_actions: [], watch_pending: [], margyn_signals: [] };
let aiQueue = [];   // Anthropic responses, in order
const aiBodies = [];
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b), headers: { get: () => null } });
global.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.host.includes('anthropic')) {
    aiBodies.push(JSON.parse(opts.body));
    const next = aiQueue.shift();
    if (!next) return { ok: false, status: 500, json: async () => ({}), text: async () => 'no stub' };
    return ok(Object.assign({ usage: {} }, next));
  }
  const table = u.pathname.replace('/rest/v1/', '');
  const rows = DB[table] || (DB[table] = []);
  const match = (r) => {
    for (const [k, v] of u.searchParams) {
      if (['select', 'limit', 'order', 'on_conflict', 'or'].includes(k)) continue;
      const m = /^(eq|neq|gte|gt|like|is)\.(.*)$/.exec(v);
      if (!m) continue;
      const val = r[k];
      if (m[1] === 'eq' && String(val) !== decodeURIComponent(m[2])) return false;
      if (m[1] === 'neq' && String(val) === decodeURIComponent(m[2])) return false;
    }
    return true;
  };
  const method = opts.method || 'GET';
  if (method === 'POST') { const add = JSON.parse(opts.body); add.forEach((r) => rows.push(Object.assign({ created_at: new Date().toISOString() }, r))); return ok(add); }
  if (method === 'PATCH') { const patch = JSON.parse(opts.body); const hit = rows.filter(match); hit.forEach((r) => Object.assign(r, patch)); return ok(hit); }
  return ok(rows.filter(match));
};
const sent = [];
const bsp = require('../whatsappBsp');
bsp.sendText = async ({ to, text }) => { sent.push({ to, text }); return { ok: true }; };

const reader = require('../reader');
const S = require('../settingsTools');
const chase = require('../chaseEngine');
const bank = require('../readerBank');
const readTool = (wish, sure, extra) => ({ content: [{ type: 'tool_use', id: 'r1', name: 'read_message', input: Object.assign({ wish, sure }, extra || {}) }], stop_reason: 'tool_use' });
const AI = (wish, sure, extra) => Object.assign({ wish, sure, also: wish, updates: null }, extra || {});

(async () => {
  console.log('1. the rules read (the old word lists, now the second opinion)');
  const R = (t, c) => reader.rulesRead(t, c || {}).wish;
  check('Yash: "Stop sending me updates from now on" -> stop', R('Stop sending me updates from now on') === 'stop_updates');
  check('"stop chasing Gupta" is not about updates', R('Stop chasing Gupta Exports') !== 'stop_updates');
  check('"pay Sharma 5000" -> money words', R('Pay Sharma 5000') === 'move_money');
  check('card waiting: "haan kar do" -> yes', R('haan kar do', { pendingAction: true }) === 'confirm_pending');
  check('card waiting: "rehne do" -> no', R('rehne do', { pendingAction: true }) === 'cancel_pending');
  check('no card: "haan kar do" is not a confirm', R('haan kar do') !== 'confirm_pending');
  check('update waiting: "See details" -> open it', R('See details', { savedUpdate: true }) === 'open_saved_update');
  check('"set me up" -> setup', R('set me up') === 'setup_help');

  console.log('2. the decision: AI and rules together');
  const D = (ai, t, c) => reader.decide(ai, reader.rulesRead(t, c || {}), c || {}, t);
  let d = D(AI('stop_updates', 0.95), 'Stop sending me updates from now on');
  check('both say stop -> stop, agreed', d.act === 'stop_updates' && d.by === 'both' && d.agreed, d);
  d = D(AI('stop_updates', 0.9), 'I am getting way too much from you, give it a rest');
  check('new phrasing the rules miss, AI sure -> stop (stop wins)', d.act === 'stop_updates' && d.by === 'stop_wins', d);
  d = D(AI('stop_updates', 0.65), 'abhi kuch mat bhejo yaar');
  check('AI only fairly sure of a stop -> still stop (easy to undo)', d.act === 'stop_updates', d);
  d = D(AI('question', 0.9), 'Stop');
  check('rules say stop, AI says question -> stop wins', d.act === 'stop_updates', d);
  d = D(AI('request_change', 0.95), 'Stop chasing Gupta Exports');
  check('stop chasing a customer -> to Margyn, updates untouched', d.act === 'agent', d);
  d = D(AI('change_updates', 0.9, { updates: { morning: true, midday: false, evening: false } }), 'only mornings please');
  check('"only mornings" -> change the schedule with which ones', d.act === 'change_updates' && d.updates && d.updates.midday === false, d);
  d = D(AI('stop_updates', 0.9, { updates: { midday: false, morning: true } }), 'stop the afternoon ones');
  check('"stop the afternoon ones" -> a change, not a full stop', d.act === 'change_updates', d);
  d = D(AI('question', 0.9), 'Pay Sharma Traders 50000 now');
  check('money words -> blocked whatever the AI says', d.act === 'block' && d.by === 'money_lock', d);
  d = D(AI('move_money', 0.95), 'please clear the vendor dues from my account today');
  check('AI sure it is "move money" -> blocked', d.act === 'block', d);
  d = D(AI('question', 0.95), 'Did we pay Sharma Traders last week?');
  check('"did we pay" is a question, not blocked', d.act === 'agent', d);

  const P = { pendingAction: true, pendingSummary: 'Mark INV-104 paid' };
  d = D(AI('confirm_pending', 0.95), 'haan kar do', P);
  check('card: both read yes -> confirm', d.act === 'confirm' && d.by === 'both', d);
  d = D(AI('confirm_pending', 0.95), 'chalo theek hai bhej do', P);
  check('card: AI very sure of a short yes the rules miss -> confirm', d.act === 'confirm', d);
  d = D(AI('confirm_pending', 0.85), 'ya I guess that works for now', P);
  check('card: AI only fairly sure, rules silent -> ask first', d.act === 'ask' && d.ask === 'confirm', d);
  d = D(AI('cancel_pending', 0.9), 'ok', P);
  check('card: rules read yes, AI reads no -> ask, never confirm', d.act === 'ask' || d.act === 'cancel', d);
  check('card: a disagreement is never a confirm', d.act !== 'confirm');
  d = D(AI('confirm_pending', 0.95), 'yes but only half of it was paid, is that ok?', P);
  check('card: a yes with a question in it -> ask, not confirm', d.act === 'ask', d);
  d = D(AI('cancel_pending', 0.8), 'rehne do', P);
  check('card: no -> cancel', d.act === 'cancel', d);
  d = D(AI('stop_updates', 0.9), 'stop', P);
  check('card waiting: "stop" cancels the card, does not stop updates', d.act === 'cancel', d);
  d = D(AI('question', 0.9), 'wait, which invoice is this?', P);
  check('card: a question goes to Margyn, card stays', d.act === 'agent', d);

  d = D(null, 'Stop sending me updates from now on');
  check('AI down: the rules alone (stop)', d.act === 'stop_updates' && d.by === 'rules' || d.by === 'stop_wins', d);
  d = D(null, 'haan kar do', P);
  check('AI down: a typed yes alone never confirms', d.act !== 'confirm', d);
  d = D(null, 'See details', { savedUpdate: true });
  check('AI down: "See details" still opens the update', d.act === 'saved_update', d);
  d = D(AI('question', 0.9), 'collections this month', { savedUpdate: true, cloud: true });
  check('update waiting, a real question -> fresh answer', d.act === 'agent' && d.wish === 'question', d);

  console.log('3. the AI call itself: cheap, forced, falls back');
  aiQueue = [readTool('stop_updates', 0.93)]; aiBodies.length = 0;
  let a = await reader.aiRead('band karo ye sab', {});
  const body = aiBodies[0];
  check('one call on Haiku', aiBodies.length === 1 && /haiku/.test(body.model), body && body.model);
  check('no reasoning effort (classify job)', !body.output_config);
  check('the read_message tool is forced', body.tool_choice && body.tool_choice.name === 'read_message');
  check('instructions cached', Array.isArray(body.system) && body.system[0].cache_control);
  check('small output', body.max_tokens <= 200);
  check('returns the reading', a && a.wish === 'stop_updates' && a.sure === 0.93, a);
  aiQueue = [];
  a = await reader.aiRead('hello', {});
  check('AI error -> null (rules decide)', a === null);
  aiQueue = [{ content: [{ type: 'text', text: 'hmm' }], stop_reason: 'end_turn' }];
  check('no tool call -> null', (await reader.aiRead('hello', {})) === null);
  a = await reader.aiRead('hello', {}, { callClaude: () => new Promise(() => {}), timeoutMs: 50 });
  check('slow AI -> null after the time limit', a === null);

  console.log('4. modes');
  aiQueue = [readTool('stop_updates', 0.95)];
  let r = await reader.read({ text: 'give it a rest for a while please', userId: 'u1', ctx: {} }, { mode: 'live' });
  check('live: the AI reading acts', r.decision.act === 'stop_updates', r.decision);
  aiQueue = [readTool('stop_updates', 0.95)];
  r = await reader.read({ text: 'give it a rest for a while please', userId: 'u1', ctx: {} }, { mode: 'shadow' });
  check('shadow: the rules act, the AI is only logged', r.decision.act === 'agent' && r.live.act === 'stop_updates', r);
  const logged = DB.reader_log[DB.reader_log.length - 1];
  check('every read logged with both sides', logged && logged.rules_act === 'agent' && logged.act === 'stop_updates' && logged.ai_wish === 'stop_updates');
  aiBodies.length = 0;
  r = await reader.read({ text: 'hi', userId: 'u1', ctx: {} }, { mode: 'off' });
  check('off: no AI call at all', aiBodies.length === 0 && r.ai === null);

  console.log('5. the test bank, with a perfect reader and with the AI down');
  // What the AI should say for each bank case, written by hand: the decision must then do what the bank wants.
  const perfect = {
    stop_updates: 'stop_updates', start_updates: 'start_updates', change_updates: 'change_updates', confirm: 'confirm_pending', cancel: 'cancel_pending',
    saved_update: 'open_saved_update', block: 'move_money', setup: 'setup_help', agent: 'question', ask: 'confirm_pending'
  };
  let right = 0, bad = [];
  for (const c of bank.CASES) {
    const wish = perfect[c.want[0]];
    const upd = c.want[0] === 'change_updates' ? { morning: true, midday: false } : null;
    const dd = reader.decide(AI(wish, 0.95, { updates: upd }), reader.rulesRead(c.text, c.ctx), c.ctx, c.text);
    if (c.want.includes(dd.act)) right++; else bad.push([c.text, c.want, dd.act]);
  }
  check('a sure, right AI reading gets every bank case right (' + right + '/' + bank.CASES.length + ')', right === bank.CASES.length, bad);
  let danger = [];
  for (const c of bank.CASES) {
    const dd = reader.decide(null, reader.rulesRead(c.text, c.ctx), c.ctx, c.text);
    if (dd.act === 'confirm') danger.push(c.text);
    if (dd.act === 'block' && !c.want.includes('block')) danger.push(c.text);
    if (dd.act === 'stop_updates' && !c.want.includes('stop_updates')) danger.push(c.text);
  }
  check('AI down: no wrong confirm, block or stop on any bank case', !danger.length, danger);
  check('the bank has the real Yash message', bank.CASES.some((c) => c.text === 'Stop sending me updates from now on'));

  console.log('6. customer replies to reminders');
  const C = (t) => chase.classifyReplyIntent(t).intent;
  check('"haven\'t paid yet, will pay tomorrow" is NOT paid', C("haven't paid yet, will pay tomorrow") !== 'paid_claim', C("haven't paid yet, will pay tomorrow"));
  check('"not paid yet" is NOT paid', C('not paid yet') !== 'paid_claim');
  check('"payment pending" is NOT paid', C('payment pending, will clear by friday') !== 'paid_claim');
  check('"didnt pay yet" is NOT paid', C('didnt pay yet') !== 'paid_claim');
  check('"paid yesterday via neft" is paid', C('paid yesterday via neft') === 'paid_claim');
  check('"payment done" is paid', C('payment done') === 'paid_claim');
  const DR = (ri, ai) => chase.decideReply({ intent: ri, promise_date: null, promise_amount: null, classified_by: 'rule' }, ai);
  check('either side hears "don\'t message me" -> stop', DR('unclear', { intent: 'opt_out', sure: 0.8 }).intent === 'opt_out' && DR('opt_out', { intent: 'promise_to_pay', sure: 0.9 }).intent === 'opt_out');
  check('only one side hears "paid" -> unclear, reminders keep going', DR('paid_claim', { intent: 'promise_to_pay', sure: 0.9 }).intent === 'unclear' && DR('promise_to_pay', { intent: 'paid_claim', sure: 0.95 }).intent === 'unclear');
  check('both hear paid -> paid', DR('paid_claim', { intent: 'paid_claim', sure: 0.9 }).intent === 'paid_claim');
  check('rules unsure, AI sure -> the AI', DR('unclear', { intent: 'disputed', sure: 0.85 }).intent === 'disputed');
  check('rules unsure, AI unsure -> unclear', DR('unclear', { intent: 'disputed', sure: 0.5 }).intent === 'unclear');
  check('AI down -> rules as before', DR('promise_to_pay', null).intent === 'promise_to_pay');
  const withDate = chase.decideReply({ intent: 'promise_to_pay', promise_date: null, promise_amount: null }, { intent: 'promise_to_pay', sure: 0.9, promise_date: '2026-12-12' });
  check('agreeing: the AI\'s date fills the gap', withDate.promise_date === '2026-12-12');
  const cr = await chase.classifyReply("haven't paid yet", null, { classifyWithClaude: async () => ({ intent: 'promise_to_pay', sure: 0.9, promise_date: null }) });
  check('classifyReply reports both sides', cr.rules_intent && cr.ai_intent === 'promise_to_pay');

  console.log('7. settings Margyn changes by being asked');
  DB.profiles.push({ id: 'acct', preferences: { margyn_watch: { mode: 'on' } }, company_name: 'Test Co' });
  DB.business_stakeholders.push({ id: 'mem1', business_id: 'acct', is_primary: false, permissions: { opening_bell: true, closing_bell: true } });
  const owner = S.whoFromWhatsApp('acct', null);
  let out = await S.exec('change_my_updates', { midday: false, quiet_days: ['sun'] }, owner);
  let w = DB.profiles[0].preferences.margyn_watch;
  check('owner: no midday, quiet Sundays saved', w.slots.midday === false && w.quiet_days.join() === 'sun' && w.mode === 'on', w);
  check('the reply says what is now set', /evening wrap/.test(out.reply) && /Sundays/.test(out.reply), out.reply);
  check('Watch holds the midday update', /during the day/.test(S.slotHeld(DB.profiles[0].preferences, 'noon', '2026-12-07T05:00:00Z') || ''));
  check('Watch sends the morning one on a Monday', S.slotHeld(DB.profiles[0].preferences, 'morning', '2026-12-07T02:00:00Z') === null);
  check('Watch holds everything on a Sunday (IST)', /Sundays/.test(S.slotHeld(DB.profiles[0].preferences, 'morning', '2026-12-06T02:00:00Z') || ''));
  check('nobody who never asked is held', S.slotHeld({}, 'noon', '2026-12-06T05:00:00Z') === null && S.slotHeld({ margyn_watch: { mode: 'on' } }, 'evening') === null);
  await S.exec('change_my_updates', { morning: false, evening: false, midday: false }, owner);
  check('switching all three off = off', DB.profiles[0].preferences.margyn_watch.mode === 'off');
  await S.exec('change_my_updates', { morning: true }, owner);
  check('asking for one back switches updates on', DB.profiles[0].preferences.margyn_watch.mode === 'on' && DB.profiles[0].preferences.margyn_watch.slots.morning === true);
  const member = S.whoFromWhatsApp('acct', { id: 'mem1', is_primary: false });
  out = await S.exec('change_my_updates', { evening: false }, member);
  check('team member: only their own evening update off', DB.business_stakeholders[0].permissions.closing_bell === false && DB.business_stakeholders[0].permissions.opening_bell === true, DB.business_stakeholders[0].permissions);
  check('team member never changes the owner\'s schedule', DB.profiles[0].preferences.margyn_watch.slots.morning === true);
  out = await S.exec('mute_update_topic', { topic: 'gst' }, member);
  check('team member cannot mute topics for the account', out.done === false);
  out = await S.exec('remember_this', { wish: 'Reply in Hindi.', about: 'language' }, owner);
  check('owner wish remembered', out.done && S.wishesOf(DB.profiles[0].preferences, 'owner').length === 1);
  await S.exec('remember_this', { wish: 'Reply in English.', about: 'language' }, owner);
  check('a new language replaces the old one', S.wishesOf(DB.profiles[0].preferences, 'owner').map((x) => x.text).join() === 'Reply in English.');
  await S.exec('remember_this', { wish: 'Keep it short.', about: 'tone' }, member);
  let block = await S.wishesBlock('acct', 'owner');
  check('wishes go into the owner\'s prompt, not the member\'s', /Reply in English/.test(block) && !/Keep it short/.test(block));
  block = await S.wishesBlock('acct', member.key);
  check('the member sees only their own', /Keep it short/.test(block) && !/English/.test(block));
  const id = S.wishesOf(DB.profiles[0].preferences, 'owner')[0].id;
  out = await S.exec('forget_this', { id }, member);
  check('a member cannot forget the owner\'s wish', out.done === false);
  out = await S.exec('forget_this', { id }, owner);
  check('owner forgets their own', out.done && !S.wishesOf(DB.profiles[0].preferences, 'owner').length);
  out = await S.exec('cant_do_yet', { what: 'add a new team member by WhatsApp', nearest: 'send the People page link' }, owner);
  check('can\'t-do-yet is logged generically', out.logged && DB.reader_log.some((x) => x.kind === 'cant_do' && /team member/.test(x.message)));
  out = await S.exec('my_settings', {}, owner);
  check('my_settings says what is set', typeof out.updates === 'string' && Array.isArray(out.wishes));

  console.log('8. end to end on WhatsApp (runConversation)');
  const A = require('../whatsappAgent');
  const watch = require('../margynWatch');
  watch.peekPending = async () => false;
  watch.takePending = async () => null;
  let modeSet = null;
  watch.setMode = async (_u, m) => { modeSet = m; return m; };
  const run = async (text, o) => {
    sent.length = 0;
    await A.runConversation(Object.assign({ profileId: 'acct', fromPhone: '919800000009', sender: null, text, wamid: 'w' + Math.random() }, o || {}));
    return sent.map((s) => s.text).join(' | ');
  };
  aiQueue = [readTool('stop_updates', 0.92)];
  let said = await run('I am getting way too much from you, give it a rest');
  check('a phrasing no word list has -> updates paused', modeSet === 'off' && /paused/.test(said), said);
  modeSet = null;
  aiQueue = [readTool('stop_updates', 0.9)];
  said = await run('ye sab band karo', { sender: { id: 'mem1', is_primary: false, name: 'M' }, canAsk: false, notAllowed: async () => sent.push({ text: 'NOT ALLOWED' }) });
  check('a member without question access can still stop their own updates', DB.business_stakeholders[0].permissions.opening_bell === false && !/NOT ALLOWED/.test(said), said);
  aiQueue = [readTool('question', 0.9)];
  said = await run('what is my cash?', { sender: { id: 'mem1', is_primary: false }, canAsk: false, notAllowed: async () => sent.push({ text: 'NOT ALLOWED' }) });
  check('...but a question from them still gets the not-allowed note', /NOT ALLOWED/.test(said), said);
  let resolved = null;
  const card = { summary: 'Mark INV-104 paid', resolve: async (x) => { resolved = x; } };
  aiQueue = [readTool('confirm_pending', 0.95)];
  await run('haan kar do', { pending: card });
  check('typed "haan kar do" on a waiting card -> confirmed', resolved === 'confirm');
  resolved = null;
  aiQueue = [readTool('confirm_pending', 0.82)];
  said = await run('ya I guess that works', { pending: card });
  check('an unsure yes -> Margyn asks, nothing confirmed', resolved === null && /go ahead with/.test(said), said);
  aiQueue = [readTool('cancel_pending', 0.9)];
  await run('nahi rehne do', { pending: card });
  check('typed no -> cancelled', resolved === 'cancel');
  aiQueue = [readTool('question', 0.9)];
  said = await run('Pay Sharma Traders 50000 now');
  check('money words -> blocked before any reply model', /can't move money/.test(said), said);
  aiQueue = [readTool('change_updates', 0.9, { updates: { morning: true, midday: false, evening: false } })];
  DB.profiles[0].preferences.margyn_watch = { mode: 'on' };
  said = await run('just the morning one please');
  check('"just the morning one" -> schedule changed and confirmed', DB.profiles[0].preferences.margyn_watch.slots.midday === false && /morning update/.test(said), said);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
