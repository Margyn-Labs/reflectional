/**
 * api/_lib/settingsTools.js
 * Things Margyn can change for you just by being asked, on every channel
 * (WhatsApp, app chat, the Margyn panel and voice). Added 6 Dec 2026
 * (PLAN-FREEFORM-MARGYN-2026-12-06.md, step 3 + 4).
 *
 *   change_my_updates   which scheduled updates you get (morning / through the day / evening), quiet days, on / off
 *   mute_update_topic   stop (or restart) one kind of point in the updates, e.g. GST reminders
 *   remember_this       a standing wish: "reply in Hindi", "don't mention GST", "only ping me above ₹1 lakh"
 *   forget_this         drop one standing wish, or all of them
 *   my_settings         what is set right now
 *   link_my_whatsapp    save a new owner's own WhatsApp number (app only, only when none is set yet)
 *   cant_do_yet         Margyn was asked for something it has no way to do: say so honestly and log it
 *
 * All of these are settings, easy to undo, and never touch the books or
 * money, so they act straight away (no Confirm card). Who may change what:
 *   - the owner (or a login with Edit) changes the account's updates;
 *   - a team member changes only their own morning / evening updates;
 *   - everyone keeps their own standing wishes.
 *
 * Where it lives (no new table needed):
 *   profiles.preferences.margyn_watch.slots      { morning, midday, evening } (missing = on)
 *   profiles.preferences.margyn_watch.quiet_days ['sun', ...] (IST)
 *   profiles.preferences.margyn_wishes           [{ id, who, text, about, at }]
 *   reader_log (kind 'cant_do')                  what people asked for that Margyn can't do yet
 *
 * Zero-npm, CommonJS.
 */
const { selectRows, updateRows, insertRows } = require('./supabaseRest');

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' };
const SLOT_NAMES = { morning: 'the morning update', midday: 'the short updates during the day', evening: 'the evening wrap' };
const MAX_WISHES = 15;

// Friendly names for the kinds of point an update can carry (booksEngine / watchBrief kinds).
const TOPICS = {
  gst: ['gst_due'],
  overdue: ['overdue_total', 'newly_overdue', 'old_debts', 'late', 'slipping'],
  quiet_customers: ['quiet', 'insight_shrinking'],
  sales_trend: ['sales_trend', 'insight_growing'],
  expenses: ['expense_jump', 'commission'],
  margins: ['below_cost', 'unit_mismatch'],
  big_customers: ['concentration'],
  collections_speed: ['collection_days', 'insight_slow', 'insight_late_share'],
  duplicates: ['duplicate'],
  books_out_of_date: ['stale', 'unbooked'],
  part_payments: ['short_paid'],
  borrowing: ['insight_late_vs_borrowed']
};

const TOOLS = [
  {
    name: 'change_my_updates',
    description: "Change which of Margyn's scheduled WhatsApp updates the person gets, and when: the morning update, the short updates during the day (10:30 to 5 pm, only when money moves), the evening wrap, days with no updates at all (e.g. Sundays), or all of them on / off. Use it for ANY wording: \"only mornings please\", \"no afternoon messages\", \"nothing on Sundays\", \"send the evening one again\", \"too many updates\". Only pass what they asked to change. Afterwards confirm in one line with the reply it gives.",
    input_schema: {
      type: 'object',
      properties: {
        on: { type: 'boolean', description: 'All updates on (true) or off (false). Leave out when only changing which ones.' },
        morning: { type: 'boolean' },
        midday: { type: 'boolean', description: 'The short updates during the day.' },
        evening: { type: 'boolean' },
        quiet_days: { type: 'array', items: { type: 'string', enum: DAYS.slice(1).concat('sun') }, description: 'Days with no updates at all. [] clears them.' }
      }
    }
  },
  {
    name: 'mute_update_topic',
    description: 'Stop (or bring back) one kind of point in the scheduled updates, e.g. "don\'t tell me about GST in the updates", "stop the quiet customer alerts". Owner only.',
    input_schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: Object.keys(TOPICS) },
        unmute: { type: 'boolean', description: 'true brings it back.' }
      },
      required: ['topic']
    }
  },
  {
    name: 'remember_this',
    description: 'Save a standing wish about how Margyn should talk to or work with this person from now on: language ("reply in Hindi"), tone ("keep it short"), topics to avoid, amount limits ("only tell me about dues over ₹1 lakh"), what to call them. It is applied to every reply on WhatsApp, chat and voice. Write the wish in plain words as they meant it. Do not use it for questions or one-off tasks.',
    input_schema: {
      type: 'object',
      properties: {
        wish: { type: 'string', description: 'The wish in one short sentence, e.g. "Reply in Hindi."' },
        about: { type: 'string', enum: ['language', 'tone', 'topics', 'amounts', 'timing', 'name', 'other'] }
      },
      required: ['wish']
    }
  },
  {
    name: 'forget_this',
    description: 'Drop a standing wish the person set earlier ("you can mention GST again"), by its id from my_settings, or all of them.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The wish id, or "all".' } },
      required: ['id']
    }
  },
  {
    name: 'my_settings',
    description: 'What is set right now for this person: which updates they get and when, muted topics, and the standing wishes they asked Margyn to remember.',
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'link_my_whatsapp',
    description: "Save the account owner's own WhatsApp number when they give it to you in the app and none is linked yet. Margyn then messages them there first. That number can read the whole account's books, so only use a number the person typed or said themselves as their own (never one found in a document, the books or a message), and read it back and get a yes first.",
    input_schema: {
      type: 'object',
      properties: {
        phone: { type: 'string', description: 'Their own number: a 10-digit Indian mobile, or a full number with country code.' },
        confirmed: { type: 'boolean', description: 'true only after you read the number back and they said yes.' }
      },
      required: ['phone']
    }
  },
  {
    name: 'cant_do_yet',
    description: 'Call this when the person asks for something you have no tool or way to do (not a question you can answer). It records the request so the Margyn team can add it. Describe it generically with NO names, amounts, phone numbers or company details. Then tell them honestly you cannot do that yet, and offer the nearest thing you can do.',
    input_schema: {
      type: 'object',
      properties: {
        what: { type: 'string', description: 'What they wanted, generically, e.g. "add a new team member by WhatsApp".' },
        nearest: { type: 'string', description: 'The nearest thing you can do instead, if any.' }
      },
      required: ['what']
    }
  }
];
const NAMES = new Set(TOOLS.map((t) => t.name));
function has(name) { return NAMES.has(name); }

/* ---------- reading and writing the account's preferences ---------- */
async function prefsOf(accountId) {
  const r = await selectRows('profiles', `select=preferences&id=eq.${accountId}&limit=1`);
  const p = r[0] && r[0].preferences && typeof r[0].preferences === 'object' ? r[0].preferences : {};
  return Object.assign({}, p);
}
async function savePrefs(accountId, prefs) {
  await updateRows('profiles', `id=eq.${accountId}`, { preferences: prefs });
}

/** The account's schedule (pure). Missing = on. */
function scheduleOf(prefs) {
  const w = (prefs && prefs.margyn_watch) || {};
  const s = w.slots && typeof w.slots === 'object' ? w.slots : {};
  return {
    mode: ['off', 'preview', 'on'].includes(w.mode) ? w.mode : 'off',
    morning: s.morning !== false, midday: s.midday !== false, evening: s.evening !== false,
    quiet_days: Array.isArray(w.quiet_days) ? w.quiet_days.filter((d) => DAYS.includes(d)) : []
  };
}

/** Watch asks this before an owner's update goes out: null = send, else the reason it is held. Pure. */
function slotHeld(prefs, slot, now) {
  const sc = scheduleOf(prefs);
  const key = slot === 'morning' ? 'morning' : slot === 'evening' ? 'evening' : 'midday';
  if (!sc[key]) return 'You asked not to get ' + SLOT_NAMES[key] + '.';
  if (sc.quiet_days.length) {
    const ist = new Date((now ? +new Date(now) : Date.now()) + 5.5 * 3600000);
    const day = DAYS[ist.getUTCDay()];
    if (sc.quiet_days.includes(day)) return 'You asked for no updates on ' + DAY_NAMES[day] + 's.';
  }
  return null;
}

function listJoin(xs) { return xs.length <= 1 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; }
function describeSchedule(sc) {
  if (sc.mode !== 'on') return 'Your scheduled updates are off.';
  const on = ['morning', 'midday', 'evening'].filter((k) => sc[k]).map((k) => SLOT_NAMES[k]);
  const off = ['morning', 'midday', 'evening'].filter((k) => !sc[k]).map((k) => SLOT_NAMES[k]);
  let t = on.length ? 'You get ' + listJoin(on) + '.' : 'All your scheduled updates are switched off one by one.';
  if (off.length && on.length) t += ' Not ' + listJoin(off) + '.';
  if (sc.quiet_days.length) t += ' Nothing on ' + listJoin(sc.quiet_days.map((d) => DAY_NAMES[d] + 's')) + '.';
  return t;
}

/* ---------- who is asking ---------- */
/**
 * who: { accountId, key, owner, memberId, label }
 *   key: 'owner' | 'login:<auth id>' | 'wa:<stakeholder id>' — whose standing wishes these are.
 *   owner: may change the account's updates.
 *   memberId: business_stakeholders id of a WhatsApp team member (their own updates).
 */
function whoFromWhatsApp(accountId, sender) {
  if (!sender || sender.is_primary) return { accountId, key: 'owner', owner: true, memberId: null };
  const key = sender.login && sender.login.user_id ? 'login:' + sender.login.user_id : 'wa:' + sender.id;
  return { accountId, key, owner: false, memberId: sender.id || null };
}
function whoFromApp(user) {
  if (!user.member) return { accountId: user.id, key: 'owner', owner: true, memberId: null, app: true };
  const perms = user.member.permissions || [];
  return { accountId: user.id, key: 'login:' + (user.auth_id || user.member.user_id || user.member.id), owner: Array.isArray(perms) && perms.includes('edit'), memberId: null, app: true };
}

/* ---------- the tools ---------- */
async function changeUpdates(input, who, deps) {
  const i = input || {};
  if (!who.owner) {
    // A team member: their own morning / evening updates (People), never the owner's.
    if (!who.memberId) return { done: false, reply: 'Only the account owner can change the updates for this account. They can do it in the app under Conversations.' };
    const row = (await selectRows('business_stakeholders', `select=id,permissions&id=eq.${who.memberId}&limit=1`))[0];
    if (!row) return { done: false, reply: 'I couldn\'t find your number on the account just now.' };
    const perms = Object.assign({}, row.permissions || {});
    if (typeof i.on === 'boolean') { perms.opening_bell = i.on; if (!i.on) perms.closing_bell = false; }
    if (typeof i.morning === 'boolean') perms.opening_bell = i.morning;
    if (typeof i.evening === 'boolean') perms.closing_bell = i.evening;
    const patch = { permissions: perms };
    if (perms.opening_bell || perms.closing_bell) patch.bell_consent_at = new Date().toISOString();
    await updateRows('business_stakeholders', `id=eq.${who.memberId}`, patch);
    const got = [perms.opening_bell && 'the morning update', perms.closing_bell && 'the evening wrap'].filter(Boolean);
    let reply = got.length ? 'Done. You\'ll get ' + listJoin(got) + '.' : 'Done, no more scheduled updates for you. You can still ask me anything here.';
    if (typeof i.midday === 'boolean' || (i.quiet_days && i.quiet_days.length)) reply += ' (The updates during the day and quiet days are set by the account owner.)';
    return { done: true, reply };
  }
  const prefs = await prefsOf(who.accountId);
  const w = Object.assign({}, prefs.margyn_watch || {});
  const slots = Object.assign({}, w.slots || {});
  for (const k of ['morning', 'midday', 'evening']) if (typeof i[k] === 'boolean') slots[k] = i[k];
  w.slots = slots;
  if (Array.isArray(i.quiet_days)) w.quiet_days = [...new Set(i.quiet_days.filter((d) => DAYS.includes(d)))];
  // Asking for a particular update back means they want updates: switch on.
  const wantsSome = ['morning', 'midday', 'evening'].some((k) => i[k] === true);
  if (typeof i.on === 'boolean') w.mode = i.on ? 'on' : 'off';
  else if (wantsSome && w.mode !== 'on' && w.mode !== 'preview') w.mode = 'on';
  // All three switched off one by one = off.
  if (w.mode === 'on' && ['morning', 'midday', 'evening'].every((k) => slots[k] === false)) w.mode = 'off';
  w.changed_at = new Date().toISOString();
  prefs.margyn_watch = w;
  await savePrefs(who.accountId, prefs);
  const sc = scheduleOf(prefs);
  return { done: true, schedule: sc, reply: 'Done. ' + describeSchedule(sc) + (sc.mode === 'on' ? ' Tell me any time to change it.' : ' You can still ask me anything here.') };
}

async function muteTopic(input, who, deps) {
  if (!who.owner) return { done: false, reply: 'Only the account owner can change what goes in the updates.' };
  const kinds = TOPICS[input && input.topic];
  if (!kinds) return { done: false, reply: 'I don\'t have that kind of point to switch off.' };
  const watch = (deps && deps.watch) || require('./margynWatch');
  for (const kind of kinds) await watch.mute(who.accountId, { kind, unmute: !!input.unmute });
  const label = String(input.topic).replace(/_/g, ' ');
  return { done: true, reply: input.unmute ? `Done, ${label} points are back in your updates.` : `Done, no more ${label} points in your updates. Say so any time to bring them back.` };
}

function wishesOf(prefs, key) {
  const all = Array.isArray(prefs && prefs.margyn_wishes) ? prefs.margyn_wishes : [];
  return key ? all.filter((w) => w && w.who === key) : all;
}
async function remember(input, who) {
  const text = String((input && input.wish) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!text) return { done: false, reply: 'What would you like me to remember?' };
  const prefs = await prefsOf(who.accountId);
  const all = wishesOf(prefs);
  const mine = all.filter((w) => w.who === who.key);
  if (mine.some((w) => w.text.toLowerCase() === text.toLowerCase())) return { done: true, reply: 'I already have that one.' };
  const about = ['language', 'tone', 'topics', 'amounts', 'timing', 'name', 'other'].includes(input.about) ? input.about : 'other';
  // One per kind of language / name: the newest replaces the old.
  const keep = all.filter((w) => !(w.who === who.key && (about === 'language' || about === 'name') && w.about === about));
  const id = Math.random().toString(36).slice(2, 8);
  keep.push({ id, who: who.key, text, about, at: new Date().toISOString() });
  const trimmed = keep.filter((w) => w.who !== who.key).concat(keep.filter((w) => w.who === who.key).slice(-MAX_WISHES));
  prefs.margyn_wishes = trimmed;
  await savePrefs(who.accountId, prefs);
  const note = about === 'amounts' || about === 'timing'
    ? ' I\'ll follow it in my replies; for the scheduled updates themselves, tell me which ones you want and when.' : '';
  return { done: true, id, reply: 'Got it, I\'ll remember: "' + text + '".' + note };
}
async function forget(input, who) {
  const id = String((input && input.id) || '').trim();
  const prefs = await prefsOf(who.accountId);
  const all = wishesOf(prefs);
  const next = id === 'all' ? all.filter((w) => w.who !== who.key) : all.filter((w) => !(w.who === who.key && w.id === id));
  if (next.length === all.length) return { done: false, reply: 'I couldn\'t find that one. Ask me what I remember to see the list.' };
  prefs.margyn_wishes = next;
  await savePrefs(who.accountId, prefs);
  return { done: true, reply: id === 'all' ? 'Done, I\'ve forgotten all of them.' : 'Done, forgotten.' };
}
async function settings(who) {
  const prefs = await prefsOf(who.accountId);
  const out = { wishes: wishesOf(prefs, who.key).map((w) => ({ id: w.id, wish: w.text, about: w.about })) };
  if (who.owner) {
    out.updates = describeSchedule(scheduleOf(prefs));
    try {
      const muted = await selectRows('margyn_signals', `select=kind&user_id=eq.${who.accountId}&status=eq.muted&key=like.mute:*&limit=50`);
      const kinds = new Set(muted.map((m) => m.kind));
      out.muted_topics = Object.keys(TOPICS).filter((t) => TOPICS[t].every((k) => kinds.has(k)));
    } catch (e) { /* fine without */ }
  } else if (who.memberId) {
    const row = (await selectRows('business_stakeholders', `select=permissions&id=eq.${who.memberId}&limit=1`).catch(() => []))[0];
    const p = (row && row.permissions) || {};
    out.updates = [p.opening_bell && 'the morning update', p.closing_bell && 'the evening wrap'].filter(Boolean).length
      ? 'You get ' + listJoin([p.opening_bell && 'the morning update', p.closing_bell && 'the evening wrap'].filter(Boolean)) + '.' : 'You get no scheduled updates.';
  }
  return out;
}
async function cantDo(input, who, deps) {
  const what = String((input && input.what) || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (what) {
    try {
      await insertRows('reader_log', [{ user_id: who.accountId, surface: (deps && deps.surface) || 'whatsapp', mode: 'cant_do', kind: 'cant_do', message: what, act: 'cant_do', by: 'margyn' }]);
    } catch (e) { /* the table may not exist yet */ }
  }
  return { logged: !!what, say: 'Tell them honestly you can\'t do that yet and that the Margyn team has been told. ' + (input && input.nearest ? 'Offer: ' + String(input.nearest).slice(0, 160) : '') };
}

/** A new owner's own number. Adding one is allowed by chat; replacing one is not (it moves who can read the books). */
async function linkWhatsApp(input, who, deps) {
  const where = 'Settings > People';
  if (!who.app) return { done: false, reply: 'A WhatsApp number is linked from the Margyn app, under ' + where + '.' };
  if (who.key !== 'owner') return { done: false, reply: 'You can link your own number in the app under ' + where + '.' };
  let phone = String((input && input.phone) || '').replace(/\D/g, '').replace(/^0+/, '');
  if (phone.length === 10) phone = '91' + phone;
  if (phone.length < 11 || phone.length > 15) return { done: false, reply: 'That doesn\'t look like a full number. Send me a 10-digit mobile, or the full number with its country code.' };
  const acct = who.accountId;
  const p = (await selectRows('profiles', `select=whatsapp_phone&id=eq.${acct}&limit=1`))[0];
  if (!p) return { done: false, reply: 'I couldn\'t find your account details just now. You can add the number under ' + where + '.' };
  const had = String(p.whatsapp_phone || '').replace(/\D/g, '');
  if (had === phone) return { done: true, reply: 'That number is already linked.' };
  if (had) return { done: false, reply: 'This account already has a WhatsApp number (ending ' + had.slice(-4) + '). To change it, open ' + where + '.' };
  const [main, team] = await Promise.all([
    selectRows('profiles', `select=id&whatsapp_phone=eq.${phone}&id=neq.${acct}&limit=1`),
    selectRows('business_stakeholders', `select=id&phone=eq.${phone}&whatsapp_access=eq.true&business_id=neq.${acct}&limit=1`)
  ]);
  if (main.length || team.length) return { done: false, reply: 'That number already talks to Margyn for another business. A number can do that for one business only.' };
  if (!(input && input.confirmed === true)) return { done: false, reply: 'Read +' + phone + ' back to them and ask if it\'s right. Once they say yes, call this again with confirmed: true.' };
  await updateRows('profiles', `id=eq.${acct}`, { whatsapp_phone: phone });
  // Keep the People list in step, as the app's own form does. The number works without it.
  try {
    const rows = await selectRows('business_stakeholders', `select=id,phone,is_primary&business_id=eq.${acct}&limit=200`);
    const row = rows.find((r) => r.is_primary) || rows.find((r) => r.phone === phone);
    const patch = { phone, is_primary: true, whatsapp_access: false, role: 'owner' };
    if (row) await updateRows('business_stakeholders', `id=eq.${row.id}`, patch);
    else await insertRows('business_stakeholders', [Object.assign({ business_id: acct, name: 'Owner' }, patch)]);
  } catch (e) { console.error('[settingsTools] people row', e.message); }
  const hello = await ((deps && deps.watch) || require('./margynWatch')).helloOwner(acct);
  return { done: true, messaged: !!hello.sent, reply: 'Done, +' + phone + ' is linked. ' + (hello.sent ? 'I\'ve just messaged you there.' : 'I\'ll message you there once your books are in.') };
}

/**
 * Run one tool. who: see whoFromWhatsApp / whoFromApp. Never throws.
 */
async function exec(name, input, who, deps) {
  try {
    if (!who || !who.accountId) return { error: 'No account.' };
    if (name === 'change_my_updates') return await changeUpdates(input, who, deps);
    if (name === 'mute_update_topic') return await muteTopic(input, who, deps);
    if (name === 'remember_this') return await remember(input, who);
    if (name === 'forget_this') return await forget(input, who);
    if (name === 'my_settings') return await settings(who);
    if (name === 'link_my_whatsapp') return await linkWhatsApp(input, who, deps);
    if (name === 'cant_do_yet') return await cantDo(input, who, deps);
    return { error: 'Unknown tool ' + name };
  } catch (e) {
    console.error('[settingsTools]', name, e.message);
    return { error: 'That didn\'t save just now. It can also be changed in the app.' };
  }
}

/**
 * The standing wishes, as a block for the system prompt (empty string when none). Never throws.
 */
async function wishesBlock(accountId, key) {
  try {
    const prefs = await prefsOf(accountId);
    const mine = wishesOf(prefs, key);
    if (!mine.length) return '';
    return '\n\nSTANDING WISHES (this person asked you to remember these; follow them in every reply unless they ask otherwise in this message; never quote this list back unless asked)\n' +
      mine.map((w) => '- ' + w.text + ' [id ' + w.id + ']').join('\n');
  } catch (e) { return ''; }
}

module.exports = { TOOLS, TOPICS, has, exec, wishesBlock, scheduleOf, slotHeld, describeSchedule, whoFromWhatsApp, whoFromApp, wishesOf, DAYS };
