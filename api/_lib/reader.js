/**
 * api/_lib/reader.js
 * The Reader: what a WhatsApp message to Margyn MEANS, read by the AI and by
 * the old word rules side by side, and one decision from the two (6 Dec 2026,
 * PLAN-FREEFORM-MARGYN-2026-12-06.md).
 *
 * Why: before this, word lists decided some messages before any AI saw them
 * ("stop updates", "yes" to a confirm card, "show me the update", "set me up").
 * A phrasing not on the list fell through (5 Dec: Yash's "Stop sending me
 * updates from now on" was ignored). Now:
 *
 *   message ─┬─ AI read (Haiku, one forced tool call, ~1 s)  ─┐
 *            └─ rules read (the old word lists, free, instant) ┴─ decide() ─ act / ask / hand to Margyn
 *
 * The AI decides what was meant; the rules are the second opinion and the
 * fallback. Two locks the AI can never undo:
 *   - STOP WINS: if either side reads "stop messaging me", the messages stop
 *     (it is undone with one word, and opt-outs must always be honoured).
 *   - MONEY NEVER MOVES: there is no action that pays anyone; the money-word
 *     rule stays as an extra lock.
 * Anything hard to undo (Confirm on a change) needs both sides to agree, or a
 * very sure AI on a short reply; otherwise Margyn asks one short question.
 * The AI down or slow -> the rules alone, which is exactly the old behaviour.
 *
 * Mode: READER_MODE = live (default) | shadow | off.
 *   shadow: both read and the comparison is logged; the rules decide.
 * Every read is logged to reader_log (labels, never shown in the Ops Console
 * as text). A missing table never breaks a reply.
 *
 * Zero-npm, CommonJS.
 */
const { callClaude } = require('./claude');

const MODEL = process.env.READER_MODEL || 'claude-haiku-4-5-20251001';
const TIMEOUT_MS = Number(process.env.READER_TIMEOUT_MS) || 4500;
const MAX_TEXT = 600;

/* ---------- what a message can mean (the AI picks one) ---------- */
const WISHES = {
  stop_updates: 'They want Margyn\'s scheduled WhatsApp updates (morning update, evening wrap, the short ones in between) stopped, paused, muted or fewer — in any words or language ("stop sending me updates", "bas karo", "too many messages", "not now please"). NOT about reminders to their customers.',
  start_updates: 'They want Margyn\'s scheduled updates started again or switched on.',
  change_updates: 'They want to change WHEN or WHICH updates they get (only mornings, no afternoon ones, not on Sundays, a different time), without stopping them all.',
  confirm_pending: 'They are saying yes / go ahead to the change Margyn just offered on a Confirm card (only possible when a card is waiting).',
  cancel_pending: 'They are saying no / don\'t / leave it to the change Margyn just offered on a Confirm card (only possible when a card is waiting).',
  open_saved_update: 'They just want to see the full update Margyn told them is ready (a tap, "ok", "yes", "show me", "full update") and ask nothing new.',
  question: 'They ask something about the business, its money, its books, or how Margyn works.',
  request_change: 'They ask Margyn to DO something in the books or with reminders: mark paid, add an entry, remind / chase / stop chasing a customer, approve something, send something to someone.',
  remember_wish: 'They tell Margyn how they want it to behave from now on (reply in Hindi, don\'t mention GST, only ping me above an amount, call me by a name).',
  setup_help: 'They want to get set up, connect their books, or know where setup stands.',
  move_money: 'They want Margyn itself to pay, transfer, wire or refund money to someone.',
  small_talk: 'Only a greeting, thanks or goodbye, with nothing asked.',
  other: 'Anything else.'
};
const WISH_IDS = Object.keys(WISHES);

const READ_TOOL = {
  name: 'read_message',
  description: 'Record what the message means.',
  input_schema: {
    type: 'object',
    properties: {
      wish: { type: 'string', enum: WISH_IDS },
      sure: { type: 'number', description: 'How sure, 0 to 1. Below 0.6 if two meanings are both likely.' },
      also: { type: 'string', enum: WISH_IDS, description: 'A second meaning that is also likely, or the same as wish if none.' },
      updates: {
        type: 'object',
        description: 'Only for change_updates / stop_updates / start_updates: which updates they mean.',
        properties: {
          morning: { type: 'boolean' }, midday: { type: 'boolean' }, evening: { type: 'boolean' },
          quiet_days: { type: 'array', items: { type: 'string', enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] } }
        }
      },
      language: { type: 'string', enum: ['english', 'hindi', 'hinglish', 'other'] }
    },
    required: ['wish', 'sure']
  }
};

const SYSTEM = 'You read one WhatsApp message sent to Margyn, the finance assistant of an Indian small business, by its owner or a team member. ' +
  'It may be English, Hindi or Hinglish, with typos. Decide what they want, using WAITING (what Margyn just sent or offered) to read short replies. ' +
  'Meanings:\n' + WISH_IDS.map((w) => '- ' + w + ': ' + WISHES[w]).join('\n') +
  '\nRules: "stop"/"pause" about reminders to THEIR customers or suppliers is request_change, not stop_updates. ' +
  'A yes/no only counts as confirm_pending / cancel_pending when a Confirm card is waiting. ' +
  'A real question while an update is waiting is question, not open_saved_update. ' +
  'Asking whether something was paid is a question, not move_money. Always call read_message.';

/* ---------- the switch ---------- */
function mode() {
  const m = String(process.env.READER_MODE || 'live').toLowerCase();
  if (!process.env.ANTHROPIC_API_KEY) return 'off';
  return m === 'off' || m === 'shadow' ? m : 'live';
}

/* ---------- the rules read (the old word lists, now a second opinion) ---------- */
// Loaded lazily: whatsappAgent requires this file too.
const agentRules = () => require('./whatsappAgent');
const YES_RE = /^\s*(y(es|ep|eah|a)?|ok(ay)?|k|sure|haa?n?|ji( haan)?|theek( hai)?|thik( hai)?|done|go ahead|do it|kar ?do|confirm(ed)?|approve[d]?|please|pls|chalo|bilkul|👍)([\s,.!]+(y(es|ep|eah|a)?|ok(ay)?|sure|haa?n?|ji|theek( hai)?|thik( hai)?|done|go ahead|do it|kar ?do|confirm|please|pls|bhej do|send it|chalo|bilkul|👍))*[\s.!]*$/i;
const NO_RE = /^\s*(no|nope|nah|nahi?n?|na|cancel|don'?t|do not|mat( karo)?|rehne do|leave it|stop|chhodo|abhi nahi|not now)([\s,.!]+(no|nahi?n?|cancel|don'?t|mat karo|rehne do|leave it|thanks|please|pls|abhi nahi|not now))*[\s.!]*$/i;

/**
 * @param ctx { pendingAction: bool, savedUpdate: bool, cloud: bool }
 * @returns { wish, why } — wish null when the rules have no opinion.
 */
function rulesRead(text, ctx) {
  const c = ctx || {};
  const t = String(text || '').trim();
  const r = agentRules();
  if (!t) return { wish: null, why: 'empty' };
  if (r.isHardFinancialCommand(t)) return { wish: 'move_money', why: 'money words' };
  if (c.pendingAction) {
    if (YES_RE.test(t)) return { wish: 'confirm_pending', why: 'yes words' };
    if (NO_RE.test(t)) return { wish: 'cancel_pending', why: 'no words' };
  }
  const upd = r.updatesIntent(t);
  if (upd === 'stop') return { wish: 'stop_updates', why: 'stop words' };
  if (upd === 'start') return { wish: 'start_updates', why: 'start words' };
  if (require('./onboardText').isOnboardText(t)) return { wish: 'setup_help', why: 'setup words' };
  if (c.savedUpdate && r.isTapOrAck(t)) return { wish: 'open_saved_update', why: 'tap or ok' };
  if (r.asksSomething(t, { cloud: !!c.cloud })) return { wish: 'question', why: 'question shape' };
  return { wish: null, why: 'no rule' };
}

/* ---------- the AI read ---------- */
function waitingLines(ctx) {
  const c = ctx || {};
  const out = [];
  if (c.pendingAction) out.push('A Confirm card is waiting for their answer: "' + String(c.pendingSummary || 'a change').slice(0, 200) + '".');
  if (c.savedUpdate) out.push('Margyn told them their update is ready and is waiting to send the full update.');
  if (c.lastFromMargyn) out.push('Margyn\'s last message: "' + String(c.lastFromMargyn).replace(/\s+/g, ' ').slice(0, 300) + '"');
  if (c.isMember) out.push('The sender is a team member, not the owner.');
  return out.length ? out.join('\n') : 'Nothing is waiting.';
}

/** One forced tool call. null on any failure (the caller falls back to the rules). */
async function aiRead(text, ctx, deps) {
  const d = deps || {};
  const call = d.callClaude || callClaude;
  const user = 'WAITING:\n' + waitingLines(ctx) + '\n\nMESSAGE:\n' + String(text || '').slice(0, MAX_TEXT);
  const t0 = Date.now();
  let timer;
  try {
    const data = await Promise.race([
      call({ label: 'reader', job: 'classify', model: MODEL, max_tokens: 200, system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        tools: [READ_TOOL], tool_choice: { type: 'tool', name: 'read_message' }, messages: [{ role: 'user', content: user }] }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), d.timeoutMs || TIMEOUT_MS); })
    ]);
    const tu = (data && Array.isArray(data.content) ? data.content : []).find((b) => b.type === 'tool_use' && b.name === 'read_message');
    const i = tu && tu.input;
    if (!i || !WISH_IDS.includes(i.wish)) return null;
    const sure = typeof i.sure === 'number' && i.sure >= 0 && i.sure <= 1 ? i.sure : 0.5;
    return { wish: i.wish, sure, also: WISH_IDS.includes(i.also) ? i.also : i.wish, updates: i.updates && typeof i.updates === 'object' ? i.updates : null, language: i.language || null, ms: Date.now() - t0 };
  } catch (e) {
    console.error('[reader] AI read failed:', e && e.message);
    return null;
  } finally { clearTimeout(timer); }
}

/* ---------- the decision (pure: the tests and the eval run exactly this) ---------- */
const SURE = 0.8;
// A yes with a condition in it ("yes but only half", "haan lekin kal") is never a confirm on the AI's word alone.
const HEDGE_RE = /\b(but|only|except|half|part(ly|ial)?|instead|not all|lekin|magar|par|sirf|bas|aadha|wait|ruko|hold on|unless|if)\b/i;
/** Some updates kept on, or quiet days named: a change to the schedule rather than stopping everything. */
function partial(u) {
  if (!u || typeof u !== 'object') return false;
  const keys = ['morning', 'midday', 'evening'].filter((k) => typeof u[k] === 'boolean');
  return keys.some((k) => u[k] === true) || (Array.isArray(u.quiet_days) && u.quiet_days.length > 0);
}
/**
 * @returns { act, wish, by, agreed, ask? }
 *   act: 'stop_updates' | 'start_updates' | 'change_updates' | 'confirm' | 'cancel' | 'saved_update' | 'setup' | 'block' | 'ask' | 'agent'
 *   by:  'both' | 'ai' | 'rules' | 'stop_wins' | 'money_lock'
 */
function decide(ai, rules, ctx, text) {
  const c = ctx || {};
  const r = rules && rules.wish ? rules.wish : null;
  const a = ai && ai.wish ? ai.wish : null;
  const s = ai ? ai.sure : 0;
  const sureAi = a && s >= SURE;
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  const out = (act, wish, by, extra) => Object.assign({ act, wish, by, agreed: !!(r && a && r === a) }, extra || {});

  // Locks first.
  if (r === 'move_money' || (a === 'move_money' && s >= SURE)) return out('block', 'move_money', r === 'move_money' ? 'money_lock' : 'ai');
  const stopNotCard = !(c.pendingAction && (a === 'cancel_pending' || r === 'cancel_pending'));
  // "Stop the afternoon ones" is a change, not a full stop: the AI names which updates.
  if (a === 'change_updates' && s >= 0.6 && r === 'stop_updates' && partial(ai.updates)) return out('change_updates', a, 'ai', { updates: ai.updates });
  if (stopNotCard && (r === 'stop_updates' || (a === 'stop_updates' && s >= 0.6))) {
    if (a === 'stop_updates' && partial(ai.updates)) return out('change_updates', 'change_updates', 'ai', { updates: ai.updates });
    return out('stop_updates', 'stop_updates', r === 'stop_updates' && a === 'stop_updates' ? 'both' : 'stop_wins');
  }

  // No AI (off, down, slow): the rules alone, as before.
  if (!ai) {
    if (r === 'start_updates') return out('start_updates', r, 'rules');
    if (r === 'cancel_pending') return out('cancel', r, 'rules');
    if (r === 'setup_help') return out('setup', r, 'rules');
    if (r === 'open_saved_update') return out('saved_update', r, 'rules');
    return out('agent', r || 'other', 'rules');
  }

  // A Confirm card is waiting.
  if (c.pendingAction) {
    if (a === 'cancel_pending' && (s >= 0.6 || r === 'cancel_pending')) return out('cancel', a, r === a ? 'both' : 'ai');
    if (r === 'cancel_pending' && (!sureAi || a === 'stop_updates')) return out('cancel', r, a === 'stop_updates' ? 'both' : 'rules');
    if (a === 'confirm_pending' && r === 'confirm_pending' && s >= 0.6 && !HEDGE_RE.test(String(text))) return out('confirm', a, 'both');
    // A confirm writes: on the AI's word alone only when it is very sure and the reply is short and asks nothing.
    if (a === 'confirm_pending' && s >= 0.9 && words <= 8 && !/\?/.test(String(text)) && !HEDGE_RE.test(String(text))) return out('confirm', a, 'ai');
    if (a === 'confirm_pending' || r === 'confirm_pending') return out('ask', 'confirm_pending', r && a && r !== a ? 'disagree' : 'unsure', { ask: 'confirm' });
  }

  if (a === 'start_updates' && (sureAi || r === 'start_updates')) return out('start_updates', a, r === a ? 'both' : 'ai');
  if (r === 'start_updates' && !sureAi) return out('start_updates', r, 'rules');
  if (a === 'change_updates' && sureAi) return out('change_updates', a, 'ai', ai.updates ? { updates: ai.updates } : null);

  if (a === 'setup_help' && (s >= 0.85 || r === 'setup_help')) return out('setup', a, r === a ? 'both' : 'ai');
  if (r === 'setup_help' && !sureAi) return out('setup', r, 'rules');

  if (c.savedUpdate) {
    if (a === 'open_saved_update' && (s >= 0.7 || r === a)) return out('saved_update', a, r === a ? 'both' : 'ai');
    if (r === 'open_saved_update' && !sureAi) return out('saved_update', r, 'rules');
  }
  return out('agent', a || r || 'other', sureAi ? 'ai' : r ? 'rules' : 'ai', { note: sureAi ? a : null });
}

/** The question Margyn asks when it isn't sure enough to act. */
function askText(d, ctx) {
  if (d.ask === 'confirm') return 'Just to be sure: do you want me to go ahead with "' + String((ctx && ctx.pendingSummary) || 'the change on the card').slice(0, 160) + '"? Reply yes or no, or tap Confirm / Cancel on the card.';
  return 'Sorry, I want to get this right. Could you say that another way?';
}

/* ---------- the log ---------- */
async function log(row) {
  try {
    const { insertRows } = require('./supabaseRest');
    await insertRows('reader_log', [row]);
  } catch (e) { /* the table may not exist yet: never blocks a reply */ }
}

/**
 * Read one message: both reads, the decision, the log line.
 * @param o { text, userId, surface, ctx, phone }
 * @returns { mode, decision, ai, rules } — decision is what to do now (in shadow, the rules-only one).
 */
async function read(o, deps) {
  const m = (deps && deps.mode) || mode();
  const rules = rulesRead(o.text, o.ctx);
  const ai = m === 'off' ? null : await aiRead(o.text, o.ctx, deps);
  const live = decide(ai, rules, o.ctx, o.text);
  const rulesOnly = decide(null, rules, o.ctx, o.text);
  const decision = m === 'live' ? live : rulesOnly;
  console.log(`[reader] ${o.surface || 'whatsapp'} ${m} rules=${rules.wish || '-'} ai=${ai ? ai.wish + '/' + Math.round(ai.sure * 100) / 100 : '-'} act=${live.act} by=${live.by}${m === 'shadow' && live.act !== rulesOnly.act ? ' (rules did ' + rulesOnly.act + ')' : ''} ms=${ai ? ai.ms : '-'}`);
  if (o.userId) {
    await log({
      user_id: o.userId, surface: o.surface || 'whatsapp', mode: m, message: String(o.text || '').slice(0, MAX_TEXT),
      rules_wish: rules.wish, ai_wish: ai ? ai.wish : null, ai_sure: ai ? ai.sure : null, ai_also: ai ? ai.also : null,
      act: live.act, by: live.by, rules_act: rulesOnly.act, agreed: live.agreed, ai_ms: ai ? ai.ms : null,
      context: { pending: !!(o.ctx && o.ctx.pendingAction), saved: !!(o.ctx && o.ctx.savedUpdate), member: !!(o.ctx && o.ctx.isMember) }
    });
  }
  return { mode: m, decision, live, rulesOnly, ai, rules };
}

module.exports = { HEDGE_RE, WISHES, WISH_IDS, READ_TOOL, SYSTEM, SURE, mode, rulesRead, aiRead, decide, askText, read, log, waitingLines, YES_RE, NO_RE };
