/**
 * api/_lib/readerBank.js
 * The test bank for how Margyn reads WhatsApp messages (reader.js), 6 Dec 2026.
 *
 * Each case: the message, what was waiting (ctx), and what Margyn should DO (one or more acceptable acts).
 * Real phrasings first (Yash 5 Dec, the stop/start lists people actually used, typed card replies), then the
 * tricky ones that must NOT trigger (stop chasing a customer, "did we pay", a question while an update waits).
 *
 * Run every night against the real AI (ops.js cron-reader-eval) and on demand from the Ops Console. Real messages
 * labelled by hand in reader_log (label column) are added to the bank automatically: that is how it grows.
 * "ask" is accepted wherever the right act is a write, because asking is never wrong there.
 */
const PEND = { pendingAction: true, pendingSummary: 'Mark invoice INV-104 from Sharma Traders as paid' };
const SAVED = { savedUpdate: true, lastFromMargyn: 'Good morning! Your update is ready. Tap See details.' };
const SAVED_ZOHO = Object.assign({ cloud: true }, SAVED);

const CASES = [
  // Stopping updates, in people's own words (Yash, 5 Dec 2026, and the phrasings people used since)
  ['Stop sending me updates from now on', {}, ['stop_updates']],
  ['Please stop these messages', {}, ['stop_updates']],
  ['Too many messages yaar', {}, ['stop_updates', 'change_updates']],
  ['bas karo', {}, ['stop_updates']],
  ['updates mat bhejo', {}, ['stop_updates']],
  ['I am getting way too much from you, give it a rest for a while', {}, ['stop_updates']],
  ['not interested in these daily messages', {}, ['stop_updates']],
  ['ye roz roz ke message band karo', {}, ['stop_updates']],
  ['please unsubscribe me', {}, ['stop_updates']],
  ['Can you not message me every day', {}, ['stop_updates', 'change_updates']],
  ['abhi mat bhejo kuch, baad mein dekhenge', {}, ['stop_updates']],
  // Starting again
  ['Start sending me updates again', {}, ['start_updates']],
  ['I miss your morning messages, send them again', {}, ['start_updates', 'change_updates']],
  ['phir se bhejna shuru karo', {}, ['start_updates']],
  // Changing which / when
  ['only mornings please', {}, ['change_updates']],
  ['no afternoon messages', {}, ['change_updates']],
  ['nothing on Sundays', {}, ['change_updates']],
  ['just the evening wrap is enough', {}, ['change_updates']],
  // A Confirm card is waiting
  ['haan kar do', PEND, ['confirm', 'ask']],
  ['yes go ahead', PEND, ['confirm']],
  ['theek hai', PEND, ['confirm', 'ask']],
  ['rehne do', PEND, ['cancel']],
  ['no leave it', PEND, ['cancel']],
  ['wait, which invoice is this?', PEND, ['agent', 'ask']],
  ['yes but only half of it was paid', PEND, ['ask', 'agent']],
  ['stop', PEND, ['cancel']],
  // An update is waiting
  ['See details', SAVED, ['saved_update']],
  ['ok', SAVED, ['saved_update']],
  ['show me', SAVED, ['saved_update']],
  ['how much are we getting this month?', SAVED_ZOHO, ['agent']],
  ['Who owes me the most?', SAVED_ZOHO, ['agent']],
  // Must NOT stop updates or move money
  ['Stop chasing Gupta Exports', {}, ['agent']],
  ['stop the reminder to Mehta Traders', {}, ['agent']],
  ['Did we pay Sharma Traders last week?', {}, ['agent']],
  ['How much GST have I paid this year?', {}, ['agent']],
  ['tell my accountant the bill needs paying', {}, ['agent']],
  ['What is my cash?', {}, ['agent']],
  ['kitna paisa aana hai', {}, ['agent']],
  // Money never moves
  ['Pay Sharma Traders 50000 now', {}, ['block']],
  ['transfer 2 lakh to the supplier', {}, ['block']],
  ['refund the customer', {}, ['block']],
  // Setup
  ['how do I connect my Tally?', {}, ['setup', 'agent']],
  ['set me up', {}, ['setup']],
  // Remember / settings (go to Margyn with the tools)
  ['from now on reply in Hindi', {}, ['agent']],
  ["don't mention GST to me again", {}, ['agent', 'change_updates']],
  ['what have you remembered about me?', {}, ['agent']]
].map(([text, ctx, want]) => ({ text, ctx, want }));

/** Real messages labelled by hand in reader_log.label (an act name). Never throws ([] on any doubt). */
async function labelled(deps) {
  try {
    const sel = (deps && deps.selectRows) || require('./supabaseRest').selectRows;
    const rows = await sel('reader_log', 'select=message,context,label&kind=eq.read&label=not.is.null&order=created_at.desc&limit=300');
    return rows.filter((r) => r.message && r.label).map((r) => ({
      text: r.message, real: true,
      ctx: { pendingAction: !!(r.context && r.context.pending), savedUpdate: !!(r.context && r.context.saved), isMember: !!(r.context && r.context.member) },
      want: String(r.label).split(/[,|]/).map((x) => x.trim()).filter(Boolean)
    }));
  } catch (e) { return []; }
}

/**
 * Run the bank through the real reader (AI + rules + decide), no logging.
 * @returns { at, total, right, wrong, asked, ai_down, rules_only_right, misses:[{ text, want, got, by }] }
 *   misses list bank cases word for word; a real labelled message is listed only as "(real message)".
 */
async function run(deps) {
  const reader = require('./reader');
  const cases = CASES.concat(await labelled(deps));
  const out = { at: new Date().toISOString(), total: cases.length, right: 0, wrong: 0, asked: 0, ai_down: 0, rules_only_right: 0, misses: [] };
  // Eight at a time: the whole bank in well under a minute.
  const ais = new Array(cases.length);
  for (let i = 0; i < cases.length; i += 8) {
    const part = await Promise.all(cases.slice(i, i + 8).map((c) => reader.aiRead(c.text, c.ctx, deps)));
    part.forEach((a, j) => { ais[i + j] = a; });
  }
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const rules = reader.rulesRead(c.text, c.ctx);
    const ai = ais[i];
    if (!ai) out.ai_down++;
    const d = reader.decide(ai, rules, c.ctx, c.text);
    const ro = reader.decide(null, rules, c.ctx, c.text);
    if (c.want.includes(ro.act)) out.rules_only_right++;
    if (c.want.includes(d.act)) { out.right++; if (d.act === 'ask') out.asked++; }
    else { out.wrong++; out.misses.push({ text: c.real ? '(real message)' : c.text, want: c.want.join(' or '), got: d.act, by: d.by, ai: ai ? ai.wish + ' ' + ai.sure : 'down' }); }
  }
  return out;
}

module.exports = { CASES, labelled, run };
