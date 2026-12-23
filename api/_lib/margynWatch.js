/**
 * _lib/margynWatch.js
 * Margyn Watch: Margyn reads the books on its own a few times a day and
 * texts the owner on WhatsApp when something deserves attention, the way a
 * finance person who reads the books every morning would.
 *
 * What it says comes from booksEngine.insights(): deterministic, worked out
 * in plain JS, biggest and most urgent first. Watch only decides WHETHER to
 * say it, to WHOM, and HOW:
 *
 *  - WHETHER: each finding has a stable key. It's sent once, then not again
 *    until its cooldown passes (a week for overdue money, two months for
 *    concentration) or it gets worse by more than a quarter (then the line
 *    says by how much). One-off news (a bill that just went past due) is sent
 *    once only. At most MAX_PER_RUN points, one per customer. The midday run
 *    is for deadlines only (GST due in a few days, Tally gone quiet). The
 *    owner can mute one finding or a whole kind from the app, or reply STOP
 *    ALERTS on WhatsApp.
 *  - SHAPE (2026-10-05, watchBrief.js): a cadence, not three copies of one
 *    message. Morning (07:30) is the detailed one: where you stand, yesterday,
 *    this week, up to three points (at most two about money owed) each with
 *    why now / backing / next, and one "worth knowing" the owner wouldn't see
 *    alone. Midday (10:30) and afternoon (15:00) send only what changed since
 *    the last update, or nothing. Evening (19:00) follows up on each of the
 *    morning's points, wraps the day's money, and says what's due tomorrow.
 *    Each update keeps a snapshot (margyn_signals rows snap:morning / snap:last)
 *    so the next one can say what moved. Names the way a person says them.
 *  - TO WHOM (profiles.preferences.margyn_watch.mode, chosen in the app):
 *      off     (default) nothing is sent; findings still show in the app.
 *      preview sent to MARGYN_WATCH_PREVIEW_PHONE (the Margyn team's test
 *              number) instead of the business, so a new account can be
 *              checked before it goes live. A preview never counts as sent
 *              to the owner, so switching to On later still sends it.
 *      on      sent to the account's own WhatsApp number (profiles.whatsapp_phone,
 *              the owner's own yes to updates).
 *  - HOW: WhatsApp lets a business send free text only within 24 hours of
 *    the person's last message. Inside that window it's a normal message;
 *    outside it, an approved template carries it: WHATSAPP_TEMPLATE_ALERT_V2
 *    (a short "your update is ready" with a See details button; the full
 *    update waits in watch_pending and goes out the moment they reply) or
 *    the older WHATSAPP_TEMPLATE_ALERT (points run together on one line). Tried first:
 *    WHATSAPP_TEMPLATE_UPDATE (the update's figures, a section per line; see updateParams).
 *    With neither, nothing is sent and the app says why.
 *
 * Every finding seen is kept in margyn_signals (status open / sent / muted /
 * resolved) so the Conversations hub can show what Margyn noticed, what was
 * sent, and when. A message sent to the owner is also written into their
 * WhatsApp thread, so "1" or "why?" as a reply has the context.
 *
 * CommonJS, zero-npm.
 */

const { selectRows, insertRows, updateRows, deleteRows, restRequest } = require('./supabaseRest');
const bsp = require('./whatsappBsp');
const booksTools = require('./booksTools');
const E = require('./booksEngine');
const { track } = require('./track');
const deliveries = require('./waDeliveries');
const cashFlow = require('./cashFlowModel');
const forecastStore = require('./forecastStore');
const brief = require('./watchBrief');
const booksHealth = require('./booksHealth');
const tallyData = require('./tallyData');

const DAY = 86400000;
const MAX_PER_RUN = 3;
// How long before the same finding may be sent again (days). News kinds are once only.
const COOLDOWN_DAYS = {
  stale: 2, overdue_total: 7, slipping: 7, old_debts: 30, late: 14, short_paid: 30, quiet: 21, concentration: 60, collection_days: 30,
  commission: 60, expense_jump: 365, unbooked: 365, sales_trend: 365, below_cost: 30, unit_mismatch: 60,
  gst_due: 365, receipt: 3650, newly_overdue: 3650, duplicate: 3650,
  // "Worth knowing" (watchBrief.deepInsights): one a morning, never the same one for three weeks.
  insight_slow: 21, insight_late_share: 30, insight_shrinking: 45, insight_growing: 60, insight_late_vs_borrowed: 30
};
// Never a point of their own: good news goes in the "money in" line instead.
const NOT_A_POINT = new Set(['receipt']);
const MODES = ['off', 'preview', 'on'];
// The day's money pulses between the morning and evening updates (IST): 10:30, 12:30, 15:00, 17:00.
const INTRADAY = new Set(['midday', 'noon', 'afternoon', 'late']);
const PENDING_HOURS = 24;

const digits = (p) => String(p || '').replace(/[^\d]/g, '');

async function prefsOf(userId) {
  // The owner's name from sign-up ("Your name") lives on the account's main person (business_stakeholders,
  // is_primary); without it an account with no display_name was greeted by its company ("Hi Margyn Labs", 21 Nov).
  const ownerP = selectRows('business_stakeholders', `select=name&business_id=eq.${userId}&is_primary=eq.true&limit=1`).catch(() => []);
  let p;
  try {
    const r = await selectRows('profiles', `select=preferences,whatsapp_phone,whatsapp_opt_in,company_name&id=eq.${userId}&limit=1`);
    p = r[0] || {};
  } catch (e) {
    const r = await selectRows('profiles', `select=whatsapp_phone,whatsapp_opt_in,company_name&id=eq.${userId}&limit=1`).catch(() => []);
    p = r[0] || {};
  }
  const owner = await ownerP;
  if (owner[0] && owner[0].name) p.owner_name = owner[0].name;
  return p;
}
function modeOf(profile) {
  const w = profile && profile.preferences && profile.preferences.margyn_watch;
  const m = w && typeof w === 'object' ? w.mode : null;
  return MODES.includes(m) ? m : 'off';
}

/** Midday is for things with a clock on them, not another round of the morning's points. */
function isDeadline(x) {
  return x.kind === 'stale' || (x.kind === 'gst_due' && x.severity === 'high');
}

/**
 * The findings this run should send, given what was sent before.
 * mode 'on' ignores sends that only went to the preview phone (they never reached the owner).
 * Returns the chosen findings, each with `was` (the earlier figure) when it's back because it got worse.
 */
function choose(list, state, slot, now, mode, opts) {
  const max = (opts && opts.max) || MAX_PER_RUN;
  const byKey = new Map(state.map((s) => [s.key, s]));
  const mutedKinds = new Set(state.filter((s) => s.key.startsWith('mute:') && s.status === 'muted').map((s) => s.kind));
  const t = now ? new Date(now).getTime() : Date.now();
  const out = [], parties = new Set();
  for (const x of list) {
    if (out.length >= max) break;
    if (NOT_A_POINT.has(x.kind) || mutedKinds.has(x.kind)) continue;
    const s = byKey.get(x.key);
    if (s && s.status === 'muted') continue;
    if (INTRADAY.has(slot) && !isDeadline(x)) continue;
    // One point per customer: their overdue bills, "short paid" and "gone quiet" are one conversation.
    const pk = x.party ? E.niceName(x.party).toLowerCase() : null;
    if (pk && parties.has(pk)) continue;
    const sentAt = s && s.last_sent_at && !(mode === 'on' && s.sent_to === 'preview') ? Date.parse(s.last_sent_at) : null;
    let ok = false, was = null;
    if (!sentAt) ok = true;
    else {
      const days = (t - sentAt) / DAY;
      if (days >= (COOLDOWN_DAYS[x.kind] || 14)) ok = true;
      else {
        // Back sooner only if it got worse by more than a quarter (never twice in a day). Smaller is not news.
        const prev = Number(s.impact) || 0;
        if (days >= 1 && prev > 0 && (x.impact || 0) > prev * 1.25) { ok = true; was = { impact: prev, at: s.last_sent_at }; }
      }
    }
    if (!ok) continue;
    if (pk) parties.add(pk);
    out.push(was ? Object.assign({}, x, { was }) : x);
  }
  return out;
}

function greeting(slot) {
  return slot === 'morning' ? 'Good morning' : slot === 'evening' ? 'Evening update' : slot === 'midday' ? 'Heads up' : 'Your update';
}
function shortCompany(name) { return String(name || 'your business').replace(/\s*\(\d{4}-\d{2,4}\)\s*$/, '').replace(/\s+((pvt|private)\.?\s+)?(ltd|limited|llp)\.?$/i, '').trim(); }
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "3 Oct, 6:58 pm" in India time. */
function istStamp(iso) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return null;
  const d = new Date(t + 5.5 * 3600000);
  let h = d.getUTCHours(); const m = String(d.getUTCMinutes()).padStart(2, '0'), ap = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}, ${h}:${m} ${ap}`;
}

/** Money in since yesterday, and the cash / overdraft position, as two short lines. Never throws. */
function context(ctx) {
  const lines = [];
  try {
    const from = new Date(ctx.today.getTime() - DAY);
    const recs = ctx.rows.filter((r) => r.kind === 'receipt' && r.dt >= from && r.total > 0);
    if (recs.length) {
      const by = new Map();
      for (const r of recs) { const k = r.party ? E.niceName(r.party) : 'others'; by.set(k, (by.get(k) || 0) + r.total); }
      const top = [...by.entries()].sort((a, b) => b[1] - a[1]);
      const tot = recs.reduce((s, r) => s + r.total, 0);
      lines.push(`Money in since yesterday: ${E.inr(tot)}` + (top.length ? ' (' + top.slice(0, 2).map(([k, v]) => `${k} ${E.inr(v)}`).join(', ') + (top.length > 2 ? ` and ${top.length - 2} more` : '') + ')' : '') + '.');
    } else lines.push(`No money from customers entered in ${ctx.source_name || 'Tally'} since yesterday.`);
  } catch (e) { /* skip the line */ }
  try {
    const cd = E.cashAndDebt(ctx);
    lines.push(`Bank and cash ${cd.cash_and_bank_total}` + (cd.total_borrowed && cd.total_borrowed !== '₹0' ? ` · overdraft and loans ${cd.total_borrowed}` : '') + '.');
  } catch (e) { /* skip the line */ }
  return lines;
}

/** One point: what, how much, what to do, and what changed if it's back. */
function pointLine(x) {
  const changed = x.was ? ` (up from ${E.inr(x.was.impact)} on ${istStamp(x.was.at).split(',')[0]})` : '';
  return `${x.title}${changed}${x.action ? ' ' + x.action : ''}`;
}

/** The WhatsApp text: when it's from, money in, cash, the points, how to reply. */
function compose(items, { company, slot, preview, firstName, lastSync, ctxLines, sourceName }) {
  const asOf = istStamp(lastSync);
  const head = (preview ? `[Preview for ${shortCompany(company)}. They have not been sent this.]\n\n` : '') +
    `${greeting(slot)}${firstName ? ' ' + firstName : ''}.` + (asOf ? ` Your ${brief.booksOf(sourceName)} as of ${asOf}:` : ` From your ${brief.booksOf(sourceName)}:`);
  const ctxBlock = (ctxLines || []).length ? '\n\n' + ctxLines.join('\n') : '';
  const body = items.length
    ? '\n\n' + (items.length === 1 ? 'One thing needs you:' : `${items.length} things need you:`) + '\n\n' + items.map((x, i) => `${i + 1}. ${pointLine(x)}`).join('\n\n')
    : '\n\nNothing new needs you today.';
  const foot = items.length > 1 ? `Reply ${items.map((_, i) => i + 1).join(', ').replace(/, (\d)$/, ' or $1')} to know more, or ask me anything.`
    : items.length ? 'Reply 1 to know more, or ask me anything.' : 'Ask me anything about your books.';
  return `${head}${ctxBlock}${body}\n\n${foot} Reply STOP ALERTS to pause these.`;
}
/** Older template: parameters can't hold new lines, so the points are run together. */
function templateParams(items, { company, firstName }) {
  const points = items.map((x, i) => `(${i + 1}) ${x.title}`).join(' ').replace(/\s+/g, ' ');
  return [String(firstName || shortCompany(company)).slice(0, 60), points.slice(0, 900)];
}
/** Template parameters from a message's one-line headline (no new lines allowed in parameters). */
/** A cut must not leave an amount without its unit ("₹24.6…" for ₹24.6 L): drop the amount it fell on. */
const whole = (t) => t.replace(/[\s,;:(]*-?₹[\d.,]*$/, '');
function headlineParams(headline, { company, firstName }, max) {
  const h = String(headline || '').replace(/\s+/g, ' ').trim(), n = max || 300;
  return [String(firstName || shortCompany(company)).slice(0, 60), h.length <= n ? h : whole(h.slice(0, n - 1).replace(/\s+\S*$/, '')) + '…'];
}
/**
 * The numbers in one template (WHATSAPP_TEMPLATE_UPDATE, Utility, 8 Oct 2026), so a closed chat still gets the
 * figures in one message. Meta keeps a template Utility when it reads as an account alert (balance updates are its
 * own example) and every value sits behind fixed words saying what it is; a body that is mostly bare {{n}} reads as
 * an "empty container" and gets rejected or filed as Marketing. So four fixed labels, each filled from the update's
 * own sections. WhatsApp: no new lines inside a value, whole body at most 1024 characters. Body
 * (WHATSAPP-TEMPLATES-MASTER.md §E):
 *   Hi {{1}}, this is your scheduled Margyn account update ({{2}}), worked out from the books you connected.
 *   Balances: {{3}} / Money in and out: {{4}} / Coming up: {{5}} / Needs your attention: {{6}}
 *   Reply to this message for the full update or to ask about any figure. (STOP line left out at submission, 8 Oct)
 * Points go by title only; Why now / Backing / Next come with the full update on any reply.
 */
const UPDATE_SLOT_NAMES = { welcome: 'first update', morning: 'morning', evening: 'evening wrap', midday: '10:30', noon: '12:30', afternoon: '3 pm', late: '5 pm' };
const UPDATE_BUCKETS = [
  { re: /where you stand/i, empty: 'same as the last update' },
  { re: /^(yesterday|today|since|last week|getting better)/i, empty: 'nothing new entered in your books yet' },
  { re: /^(this week|tomorrow)/i, empty: 'in the full update' },
  { re: /need|new thing|points|not moving/i, empty: 'nothing new since the last update' }
];
function updateParams(msg, { company, firstName, slot, now }) {
  const clip = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length <= n ? x : whole(x.slice(0, n - 1).replace(/[\s,;:.]+\S*$/, '')) + '…'; };
  const secs = [];
  for (const p of String(msg.text || '').split(/\n{2,}/)) {
    const lines = p.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length || /STOP ALERTS/.test(p) || /^Preview for/i.test(lines[0])) continue;
    const h = /^\*(.+?):?\*$/.exec(lines[0]);
    if (h) secs.push({ name: h[1], lines: lines.slice(1) });
    else if (secs.length) secs[secs.length - 1].lines.push(...lines);   // a point block under its header
  }
  const joined = (lines) => lines.filter((l) => !/^(Why now|Backing|Next):/i.test(l)).map((l) => l.replace(/[.\s]+$/, '')).join('; ');
  const day = new Date(new Date(now || Date.now()).getTime() + 5.5 * 3600000);
  const when = `${UPDATE_SLOT_NAMES[slot] || 'update'}, ${day.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][day.getUTCMonth()]}`;
  const out = [clip(firstName || shortCompany(company), 30), when];
  for (const b of UPDATE_BUCKETS) {
    const mine = secs.filter((x) => b.re.test(x.name) && x.lines.length);
    // One section fills the label as is; several say which is which ("Yesterday: …; Today: …").
    const body = mine.length === 1 && !/^(yesterday|today|since|last week|getting better|tomorrow)/i.test(mine[0].name) ? joined(mine[0].lines)
      : mine.map((x) => x.name + ': ' + joined(x.lines)).join('; ');
    out.push(body ? clip(body + '.', 165) : b.empty);
  }
  return out;
}
/** Short template: name and a one-line headline; the full update follows when they tap See details. */
function teaserParams(items, { company, firstName }) {
  const n = items.length;
  const head = (n === 1 ? 'One thing in your books needs you today: ' : `${n} things in your books need you today. The biggest: `) + (items[0] ? items[0].title : '');
  return [String(firstName || shortCompany(company)).slice(0, 60), head.replace(/\s+/g, ' ').slice(0, 300)];
}

async function sessionOpen(phone, now) {
  const d = digits(phone);
  if (!d) return false;
  try {
    const r = await selectRows('whatsapp_conversations', `select=created_at&from_phone=eq.${d}&role=eq.user&order=created_at.desc&limit=1`);
    const t = now ? new Date(now).getTime() : Date.now();
    return !!(r[0] && t - Date.parse(r[0].created_at) < 23 * 3600000);
  } catch (e) { return false; }
}

/** The full update waiting for a tap on See details. Returns false when the table isn't there yet. */
async function savePending(phone, userId, text) {
  try {
    await insertRows('watch_pending', [{ phone: digits(phone), user_id: userId, text, created_at: new Date().toISOString() }], { onConflict: 'phone', merge: true });
    return true;
  } catch (e) { return false; }
}
/** Called on any WhatsApp message from `phone`: the waiting update, once, if it's under a day old. */
async function takePending(phone) {
  const d = digits(phone);
  if (!d) return null;
  try {
    const r = await selectRows('watch_pending', `select=text,user_id,created_at&phone=eq.${d}&limit=1`);
    if (!r[0] || !r[0].text) return null;
    const row = Object.assign({}, r[0]);
    // Claim it: only the reply whose update still finds it unclaimed sends it. Two messages a second apart used
    // to both read it before either cleared it, and the full update went out twice (21 Nov 2026).
    const claimed = await updateRows('watch_pending', `phone=eq.${d}&created_at=eq.${encodeURIComponent(row.created_at)}&text=neq.`,
      { text: '', created_at: new Date(0).toISOString() }).catch(() => null);
    if (Array.isArray(claimed) && claimed.length === 0) return null;
    return Date.now() - Date.parse(row.created_at) > PENDING_HOURS * 3600000 ? null : row;
  } catch (e) { return null; }
}

/** Is a full update waiting for this number (under a day old)? Reads only, claims nothing. Never throws (false). */
async function peekPending(phone) {
  const d = digits(phone);
  if (!d) return false;
  try {
    const r = await selectRows('watch_pending', `select=created_at,text&phone=eq.${d}&limit=1`);
    return !!(r[0] && r[0].text && Date.now() - Date.parse(r[0].created_at) <= PENDING_HOURS * 3600000);
  } catch (e) { return false; }
}

async function saveState(userId, list, chosen, sentInfo, state) {
  const nowIso = new Date().toISOString();
  const prev = new Map(state.map((s) => [s.key, s]));
  const chosenKeys = new Set(chosen.map((x) => x.key));
  const rows = list.map((x) => {
    const p = prev.get(x.key) || {};
    // A preview never overwrites a real send to the owner (that would reset the owner's cooldown).
    const sent = !!(sentInfo && chosenKeys.has(x.key)) && !(sentInfo.to === 'preview' && p.sent_to === 'owner');
    return {
      user_id: userId, key: x.key, kind: x.kind, severity: x.severity, impact: Math.round(x.impact || 0),
      title: x.title, detail: x.detail || null, action: x.action || null, ask: x.ask || null,
      status: p.status === 'muted' ? 'muted' : sent ? 'sent' : (p.status === 'sent' && !p.unconfirmed ? 'sent' : 'open'),
      last_seen: nowIso,
      last_sent_at: sent ? nowIso : (p.last_sent_at || null),
      sent_count: (Number(p.sent_count) || 0) + (sent && sentInfo.to === 'owner' ? 1 : 0),
      sent_via: sent ? sentInfo.via : (p.sent_via || null),
      sent_to: sent ? sentInfo.to : (p.sent_to || null)
    };
  });
  // One row per finding: the database refuses the whole batch when a key comes twice, and from 15 to 23 Dec 2026 that
  // lost every record of what had been sent (and the figures the next update compares with) on one account.
  const byKey = new Map();
  for (const r of rows) { const h = byKey.get(r.key); if (!h || (r.last_sent_at === nowIso && h.last_sent_at !== nowIso)) byKey.set(r.key, r); }
  if (byKey.size) await insertRows('margyn_signals', [...byKey.values()], { onConflict: 'user_id,key', merge: true });
  // Findings that are no longer true are marked resolved, so they can come back later as new.
  const live = new Set(list.map((x) => x.key));
  const gone = state.filter((s) => !s.key.startsWith('mute:') && !live.has(s.key) && (s.status === 'open' || s.status === 'sent'));
  for (const s of gone.slice(0, 50)) {
    await updateRows('margyn_signals', `user_id=eq.${userId}&key=eq.${encodeURIComponent(s.key)}`, { status: 'resolved' }).catch(() => {});
  }
}

/** The snapshots kept with the updates (watchBrief.snapshot): this morning's and the last one sent. */
const SNAP_KEYS = ['snap:morning', 'snap:last'];
/**
 * Every scheduled run, one row per account per slot per India day (margyn_signals key run:<day>:<slot>, kind
 * watch_run): whether an update went out, stayed quiet or couldn't go, why, and the message. The app's
 * "Today's updates" and the Ops Console read these; delivery comes from wa_deliveries by message id.
 * Kept 8 days.
 */
async function logRun(userId, slot, entry, now) {
  const at = new Date(now || Date.now()).toISOString();
  const day = brief.istDay(now);
  const row = { user_id: userId, key: `run:${day}:${slot}`, kind: 'watch_run', status: 'resolved', title: 'Update: ' + slot,
    detail: JSON.stringify(Object.assign({ slot, day, at }, entry)), last_seen: at };
  await insertRows('margyn_signals', [row], { onConflict: 'user_id,key', merge: true }).catch(() => {});
  if (slot === 'morning') {
    const cutoff = new Date(Date.parse(at) - 8 * DAY).toISOString();
    await restRequest(`margyn_signals?user_id=eq.${userId}&kind=eq.watch_run&last_seen=lt.${encodeURIComponent(cutoff)}`, { method: 'DELETE' }).catch(() => {});
  }
}
/** The last 8 days of runs for one account, newest first. [] without the table. */
async function runs(userId) {
  try {
    const rows = await selectRows('margyn_signals', `select=key,detail&user_id=eq.${userId}&kind=eq.watch_run&order=last_seen.desc&limit=60`);
    return rows.map((r) => { try { return JSON.parse(r.detail); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
const BACKGROUND = new Set(['concentration', 'sales_trend', 'commission', 'collection_days']);
async function loadSnaps(userId) {
  const out = {};
  try {
    const rows = await selectRows('margyn_signals', `select=key,detail&user_id=eq.${userId}&key=in.(${SNAP_KEYS.map(encodeURIComponent).join(',')})`);
    for (const r of rows) if (SNAP_KEYS.includes(r.key)) { try { out[r.key.slice(5)] = JSON.parse(r.detail); } catch (e) { /* ignore */ } }
  } catch (e) { /* none yet */ }
  return out;
}
async function saveSnap(userId, name, snap) {
  // Kept as a resolved row in margyn_signals so no new table is needed; the hub never shows resolved rows.
  await insertRows('margyn_signals', [{ user_id: userId, key: 'snap:' + name, kind: 'snapshot', status: 'resolved', title: 'Snapshot', detail: JSON.stringify(snap), last_seen: new Date().toISOString() }], { onConflict: 'user_id,key', merge: true }).catch(() => {});
}

/**
 * What this slot says (watchBrief): the morning's detail, the midday and afternoon changes, the evening's
 * follow-ups. Returns { msg, sentItems } where sentItems are the findings the message raises (for cooldowns).
 */
function buildMessage(slot, ctx, fc, list, deep, state, snaps, snap, mode, o, extra) {
  const chooseMode = mode === 'preview' ? 'preview' : 'on';
  const words = { firstName: extra.firstName, preview: extra.preview, company: shortCompany(extra.company) };
  // A customer's actionable point (late, short paid, gone quiet) wins over a background fact about them
  // (concentration): one point per customer, so the background one would otherwise take the slot.
  list = brief.confirmed(snap, list); deep = brief.confirmed(snap, deep);
  const acting = new Set(list.filter((x) => x.party && !BACKGROUND.has(x.kind)).map((x) => E.niceName(x.party).toLowerCase()));
  const points = list.filter((x) => !brief.INSIGHT_KINDS.has(x.kind) && !(BACKGROUND.has(x.kind) && x.party && acting.has(E.niceName(x.party).toLowerCase())));
  if (INTRADAY.has(slot)) {
    const deadlines = choose(points, state, slot, o.now, chooseMode);
    const msg = brief.pulse(ctx, fc, snap, snaps.last, snaps.morning, deadlines, Object.assign({ slot }, words));
    return { msg, sentItems: msg.send ? deadlines.filter((d) => (msg.said || []).includes('deadline:' + d.key)) : [] };
  }
  if (slot === 'evening') {
    const morningKeys = new Set(((snaps.morning && snaps.morning.day === snap.day && snaps.morning.points) || []).map((p) => p.key));
    const fresh = choose(points.filter((x) => x.severity === 'high' && !morningKeys.has(x.key)), state, 'evening', o.now, chooseMode, { max: 1 });
    return { msg: brief.evening(ctx, fc, snap, snaps.morning, list, fresh, extra.promises, words), sentItems: fresh };
  }
  // Morning (and the app's preview): the detailed one.
  const picked = brief.mix(choose(points, state, 'morning', o.now, chooseMode, { max: 12 }));
  const insight = choose(deep, state, 'morning', o.now, chooseMode, { max: 1 })[0] || null;
  const prev = snaps.morning && snaps.morning.day !== snap.day ? snaps.morning : (snaps.morning && snaps.morning.prev) || null;
  return { msg: brief.morning(ctx, fc, snap, prev, picked, insight, Object.assign({ hist: snaps.morning && snaps.morning.hist }, words)), sentItems: picked.concat(insight ? [insight] : []), points: picked };
}

/**
 * One account. slot: 'morning' | 'midday' | 'noon' | 'afternoon' | 'late' | 'evening' | 'manual' (manual = the morning update).
 * opts.previewOnly: the app's "Preview today's update". Works out the message the owner would get next, sends
 * it only to the preview phone (and only in preview mode), and records nothing, so it never repeats or uses up
 * a point.
 */
/**
 * Wait (briefly) for a Tally sync in progress to finish, so an update never reads half-synced books
 * (tallyData.syncState). Returns true when the books are whole. waitMs: how long to keep checking.
 */
async function settled(userId, waitMs, now) {
  const until = Date.now() + Math.max(0, waitMs || 0);
  for (;;) {
    const st = await tallyData.syncState(userId, now);
    if (!st.mid) return true;
    if (Date.now() + SETTLE_POLL_MS > until) return false;
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
  }
}
const SETTLE_POLL_MS = 15000;

/** One account's update, in that account's send-guard context (a demo tenant sends nothing: sendGuard.js). */
async function watchAccount(userId, opts) {
  return require('./sendGuard').runAsAccount(userId, () => watchAccountInner(userId, opts));
}

async function watchAccountInner(userId, opts) {
  const o = opts || {};
  const slot = o.slot === 'manual' || !o.slot || !(INTRADAY.has(o.slot) || o.slot === 'evening' || o.slot === 'morning') ? 'morning' : o.slot;
  // Never read the books in the middle of a Tally sync: the morning and evening wait up to two and a half minutes
  // and then go out (they're the ones the owner expects); a pulse waits a minute, then holds for the next one.
  if (!o.previewOnly && !o.dryRun && !o.skipSettle) {
    const wait = Math.min(INTRADAY.has(slot) ? 60000 : 150000, o.waitMs != null ? o.waitMs : Infinity);
    const ok = await settled(userId, wait, o.now);
    if (!ok && INTRADAY.has(slot)) {
      await logRun(userId, slot, { outcome: 'quiet', reason: 'Tally was in the middle of a sync, so the books were half updated. This waits for the next update.' }, o.now);
      return { user: userId, slot, skipped: 'mid_sync' };
    }
  }
  const { ctx } = await booksTools.contextFor(userId);
  if (!ctx || !ctx.rows.length) {
    if (!o.previewOnly && !o.dryRun) await logRun(userId, slot, { outcome: 'skipped', reason: 'No books to read yet.' }, o.now);
    return { user: userId, skipped: 'no books' };
  }
  // Every day, for every account with books, keep the forecast and the position (forecastStore.js), so the
  // forecast's track record builds even on days nobody opens the app. The same forecast feeds the update.
  let fc = null;
  try { fc = cashFlow.build(ctx, { promises: await forecastStore.promises(userId) }); if (fc && !o.previewOnly) await forecastStore.recordDaily(userId, fc); } catch (e) { /* never blocks an update */ }
  // The daily books health check (booksHealth.js): what the accountant should fix, kept open / fixed / ignored.
  // Once a day, with the morning run, for every account with books; never blocks the update.
  let health = null;
  if (slot === 'morning' && !o.previewOnly && !o.dryRun) {
    try { health = await booksHealth.runForAccount(userId, ctx, { now: o.now }); } catch (e) { health = { ran: false, reason: String(e.message || e).slice(0, 120) }; }
  }
  // Margyn's figures against the books, kept for the Ops page (figureCheck.js): every account, every run, so Zoho
  // and Odoo and a sync whose own check didn't run are covered too.
  if (!o.previewOnly && !o.dryRun) await require('./figureCheck').record(userId, ctx, { now: o.now }).catch(() => null);
  const list = E.insights(ctx);
  let deep = [];
  try { deep = brief.deepInsights(ctx, fc); } catch (e) { /* the update goes out without it */ }
  let state;
  try { state = await selectRows('margyn_signals', `select=key,kind,status,impact,last_sent_at,sent_count,sent_via,sent_to&user_id=eq.${userId}&limit=1000`); }
  catch (e) { return { user: userId, skipped: 'margyn_signals table missing (run the SQL)' }; }
  state = state.filter((s) => !/^(snap|run):/.test(String(s.key)));
  state = await onlyDelivered(userId, state);

  const profile = await prefsOf(userId);
  // Tally accounts (Mihir's) keep exactly the greeting they had: the sign-up-name fallback is for Zoho / Odoo.
  if (String(ctx.source || '') === 'tally' || /tally/i.test(String(ctx.source_name || ''))) delete profile.owner_name;
  const mode = o.mode || modeOf(profile);
  // The owner's own choices (6 Dec 2026, settingsTools.change_my_updates): no midday ones, quiet Sundays... Missing = all on,
  // so nobody who hasn't asked gets anything different. Team members' updates are theirs (People), not held by this.
  const ownerHeld = mode === 'on' && !o.previewOnly ? require('./settingsTools').slotHeld(profile.preferences, slot, o.now) : null;
  const company = ctx.company || profile.company_name;
  const snaps = await loadSnaps(userId);
  // The newest snapshot kept: whether this read's balances agree with its entries is judged against it (watchBrief.tieVerdict).
  const prior = [snaps.last, snaps.morning].filter((x) => x && x.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] || null;
  const snap = brief.snapshot(ctx, fc, o.now, prior);
  const promises = slot === 'evening' ? await forecastStore.promises(userId) : [];
  const build = (preview) => buildMessage(slot, ctx, fc, list, deep, state, snaps, snap, mode, o, { firstName: preview ? null : (o.firstName || firstNameOf(profile)), preview, company, promises });
  const { msg, sentItems, points } = build(false);
  const all = list.concat(deep);

  if (o.previewOnly) {
    const res = { user: userId, mode, slot, company, account_name: profile.company_name || null, found: all.length, chosen: sentItems.map((x) => x.kind), text: msg.send ? msg.text : null, note: msg.send ? undefined : 'Nothing has changed enough to send an update right now.' };
    if (msg.send && mode === 'preview' && process.env.MARGYN_WATCH_PREVIEW_PHONE) {
      const to = process.env.MARGYN_WATCH_PREVIEW_PHONE;
      const s = (await sessionOpen(to, o.now)) ? await bsp.sendText({ to, text: build(true).msg.text }) : null;
      res.sent_to_preview_phone = !!(s && s.ok);
      if (s && s.ok) await deliveries.record({ messageId: s.messageId, userId, kind: 'watch', to, sentTo: 'preview_copy', keys: [] });
    }
    return res;
  }

  let sentInfo = null, result = { user: userId, mode, slot, found: all.length, chosen: sentItems.map((x) => x.kind) };
  if (health) result.books_health = { open: health.open, opened: health.opened, closed: health.closed, stored: health.stored };
  if (!msg.send) result.quiet = 'nothing changed enough to send';
  if (msg.send) result.headline = msg.headline;
  if (msg.send && ownerHeld) {
    result.not_sent = ownerHeld;
    result.held_by_choice = true;
    // The team members who asked for this update still get theirs.
    try {
      const members = await sendToMembers(userId, { slot, ownerTo: profile.whatsapp_phone, company, ctx, now: o.now, build: (fn) => { const b = buildMessage(slot, ctx, fc, list, deep, state, snaps, snap, mode, o, { firstName: fn, preview: false, company, promises }); return b.msg.send ? b.msg.text : null; } });
      if (members.length) result.members = members;
    } catch (e) { console.error('[watch] member updates', String(e.message || e).slice(0, 160)); }
  } else if (msg.send && mode !== 'off') {
    const preview = mode === 'preview';
    // Mode 'on' is the owner's own yes (it starts off, and "stop" turns it off). profiles.whatsapp_opt_in belongs to the
    // old Bells and starts false: read here, "Send it to me" said Done and nothing ever arrived (22 Dec 2026).
    const to = preview ? process.env.MARGYN_WATCH_PREVIEW_PHONE : profile.whatsapp_phone;
    if (!to) {
      result.not_sent = preview ? 'MARGYN_WATCH_PREVIEW_PHONE is not set in Vercel' : 'no WhatsApp number on the account (Settings > Profile)';
    } else {
      const firstName = preview ? null : firstNameOf(profile);
      const text = preview ? build(true).msg.text : msg.text;
      // Changes in the middle of the day go out in an open chat; outside one, only when they matter (a customer
      // on this morning's list paid, a big receipt, a deadline). A template costs money and a ping.
      const templateOk = slot === 'morning' || slot === 'evening' || msg.important;
      // The Utility numbers template (WHATSAPP_TEMPLATE_UPDATE) isn't capped like the Marketing ones and costs about
      // a seventh, so with it every update goes out, the 10:30-5 pm changes too (8 Oct 2026: they were held for the
      // evening because the only templates were Marketing). Pulses still go only when something moved, four at most.
      const utilityOk = templateOk || INTRADAY.has(slot);
      let sent = null;
      if (await sessionOpen(to, o.now)) {
        sent = await bsp.sendText({ to, text });
        if (sent && sent.ok) sentInfo = { via: 'session', to: preview ? 'preview' : 'owner' };
      }
      if (!sentInfo && utilityOk && process.env.WHATSAPP_TEMPLATE_UPDATE) {
        // The figures themselves, in one message; the full update (Why now, Backing) follows any reply.
        sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_UPDATE, params: updateParams({ text }, { company, firstName, slot, now: o.now }) });
        if (sent && sent.ok) {
          sentInfo = { via: 'template', tpl: 'update', to: preview ? 'preview' : 'owner' };
          await savePending(to, userId, text);
        }
      }
      if (!sentInfo && templateOk && process.env.WHATSAPP_TEMPLATE_ALERT_V2) {
        sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_ALERT_V2, params: headlineParams(msg.headline, { company, firstName }) });
        if (sent && sent.ok) {
          sentInfo = { via: 'template', tpl: 'v2', to: preview ? 'preview' : 'owner' };
          // The full update goes out when they tap See details (or reply anything) within a day.
          await savePending(to, userId, text);
        }
      }
      if (!sentInfo && templateOk && process.env.WHATSAPP_TEMPLATE_ALERT) {
        sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_ALERT, params: headlineParams(msg.headline, { company, firstName }, 900) });
        if (sent && sent.ok) sentInfo = { via: 'template', tpl: 'alert', to: preview ? 'preview' : 'owner' };
      }
      if (sentInfo) {
        result.sent = sentInfo;
        result.message_id = (sent && sent.messageId) || null;
        // Gupshup taking it is not WhatsApp delivering it: keep the id so the delivery report can be matched.
        await deliveries.record({ messageId: sent && sent.messageId, userId, kind: 'watch', to, sentTo: sentInfo.to, keys: sentItems.map((x) => x.key) });
        if (!preview) {
          // In the owner's thread, so a reply of "2" or "why?" has the context.
          await insertRows('whatsapp_conversations', [{ profile_id: userId, role: 'assistant', content: text, tool_calls: null, wa_message_id: (sent && sent.messageId) || null, from_phone: digits(to) }])
            .catch(() => insertRows('whatsapp_conversations', [{ profile_id: userId, role: 'assistant', content: text }]).catch(() => {}));
        }
        await track(userId, 'watch_sent', { kind: (sentItems[0] && sentItems[0].kind) || slot, points: sentItems.length, mode, via: sentInfo.via });
        if (!preview) {
          try {
            const members = await sendToMembers(userId, { slot, ownerTo: to, company, ctx, now: o.now, build: (fn) => { const b = buildMessage(slot, ctx, fc, list, deep, state, snaps, snap, mode, o, { firstName: fn, preview: false, company, promises }); return b.msg.send ? b.msg.text : null; } });
            if (members.length) result.members = members;
          } catch (e) { console.error('[watch] member updates', String(e.message || e).slice(0, 160)); }
        }
      } else if (!templateOk) {
        result.held = true;
        result.not_sent = 'No open WhatsApp chat, and this change isn\'t urgent enough to send a template for; it will be in the evening wrap.';
      } else {
        result.not_sent = (sent && sent.error) ? String(sent.error).slice(0, 160)
          : 'No open WhatsApp chat in the last 24 hours and no alert template is set, so WhatsApp won\'t accept a message from us yet.';
      }
    }
  }
  if (!o.dryRun) {
    // The day's log: what this run did and why.
    const outcome = sentInfo ? 'sent' : !msg.send ? 'quiet' : mode === 'off' ? 'off' : ownerHeld ? 'quiet' : result.held ? 'held' : 'not_sent';
    await logRun(userId, slot, {
      outcome, mode,
      reason: outcome === 'quiet' ? (ownerHeld && msg.send ? ownerHeld : msg.reason || 'Nothing worth a message.') : outcome === 'off' ? 'Updates are switched off for this account.' : (outcome === 'not_sent' || outcome === 'held') ? result.not_sent : null,
      via: sentInfo ? sentInfo.via : null, to: sentInfo ? sentInfo.to : null, message_id: result.message_id || null,
      // Which template, and the name it greets: a Marketing one WhatsApp pauses is re-sent as the Utility one (waDeliveries).
      tpl: sentInfo && sentInfo.tpl || null, name: msg.send ? (mode === 'preview' ? shortCompany(company) : (firstNameOf(profile) || shortCompany(company))) : null,
      headline: msg.send ? msg.headline : null, text: msg.send ? msg.text : null, points: sentItems.length
    }, o.now);
    // The figures below must be kept even if this fails, or the next update compares with days ago.
    try { await saveState(userId, all, sentItems, sentInfo, state); }
    catch (e) { result.save_error = String(e.message || e).slice(0, 160); console.error('[watch] could not save the findings', result.save_error); }
    // What the next update compares against. The morning's is kept all day (the evening follows up on its
    // points); "last" moves only when something went out, so small changes add up until they're worth a line.
    if (slot === 'morning') {
      snap.points = sentInfo ? (points || []).map((x) => ({ key: x.key, kind: x.kind, party: x.party || null, title: x.title })) : [];
      const prev = snaps.morning && snaps.morning.day !== snap.day ? snaps.morning : (snaps.morning && snaps.morning.prev) || null;
      if (prev) snap.prev = { day: prev.day, cash: prev.cash, recv_total: prev.recv_total };
      // Customers flagged as gone quiet or buying less: an order from them during the day is good news.
      snap.watchlist = all.filter((x) => x.party && (x.kind === 'quiet' || x.kind === 'insight_shrinking')).slice(0, 20).map((x) => ({ party: x.party, kind: x.kind }));
      // Two weeks of mornings, for Monday's "late money against a week ago".
      snap.hist = [{ day: snap.day, cash: snap.cash, recv_total: snap.recv_total, recv_late30: snap.recv_late30, late_rule: snap.late_rule }]
        .concat(((snaps.morning && snaps.morning.hist) || []).filter((h) => h.day !== snap.day)).slice(0, 14);
      await saveSnap(userId, 'morning', snap);
      await saveSnap(userId, 'last', snap);
    } else if (!(INTRADAY.has(slot) && brief.halfSynced(snap)) && (sentInfo || slot === 'evening' || !(snaps.last && snaps.last.day === snap.day))) {
      // A pulse held because the books were half updated keeps nothing: the next one compares with the last good read.
      // What's been said today (each pulse line once a day) and how many pulses went out (at most four).
      const same = snaps.last && snaps.last.day === snap.day;
      const keep = sentInfo ? { said: msg.said, pulses: msg.pulses, sig: msg.sig || null } : { said: same ? snaps.last.said : [], pulses: same ? snaps.last.pulses : 0, sig: same ? snaps.last.sig || null : null };
      await saveSnap(userId, 'last', Object.assign({}, snap, { points: undefined }, keep));
    }
  }
  return result;
}
/**
 * A point only counts as sent if WhatsApp delivered it (or the send is under a day old and still waiting).
 * On 3 Oct three updates were logged as sent to the owner and none arrived; without this, the owner's first
 * real update would skip those points for weeks. Only applied once delivery reports are actually coming in
 * for this account, so a missing webhook setting can never make Margyn repeat itself every run.
 */
async function onlyDelivered(userId, state) {
  const dl = await deliveries.recent(userId, 60);
  if (!dl || !dl.some((d) => ['delivered', 'read', 'failed'].includes(d.status))) return state;
  const ok = new Set();
  for (const d of dl) {
    const fresh = Date.now() - Date.parse(d.sent_at) < DAY;
    if (d.status === 'delivered' || d.status === 'read' || (d.status !== 'failed' && fresh)) for (const k of d.signal_keys || []) ok.add(d.sent_to + '|' + k);
  }
  return state.map((s) => (s.last_sent_at && (s.sent_to === 'owner' || s.sent_to === 'preview') && !ok.has(s.sent_to + '|' + s.key))
    ? Object.assign({}, s, { last_sent_at: null, sent_to: null, unconfirmed: true }) : s);
}

function firstNameOf(profile) {
  const name = ((profile && profile.preferences) || {}).display_name || (profile && profile.owner_name) || '';
  return String(name).trim().split(/\s+/)[0] || null;
}

/** Every account with books connected (Tally, Zoho Books or Odoo: dataLayer/books.js). Bounded so one cron run can't overrun. */
async function runWatchAll(slot, opts) {
  const o = opts || {};
  // The morning and evening may wait out a Tally sync (watchAccount), so they get most of the function's 300 s.
  const started = Date.now(), budgetMs = o.budgetMs || (slot === 'morning' || slot === 'evening' ? 200000 : 120000);   // 45 s left the last accounts out (23 Dec 2026)
  let users = [], cloud = { zoho: new Set(), odoo: new Set() }, tally = new Set();
  try {
    const rows = await selectRows('tally_installs', 'select=user_id&status=eq.active&limit=500');
    const more = await Promise.all([
      selectRows('zoho_organizations', 'select=user_id&status=eq.active&limit=500').catch(() => []),
      selectRows('connector_credentials', 'select=user_id&connector_type=eq.odoo&disconnected_at=is.null&limit=500').catch(() => [])
    ]);
    users = [...new Set(rows.concat(...more).map((r) => r.user_id).filter(Boolean))];
    tally = new Set(rows.map((r) => r.user_id));
    cloud = { zoho: new Set(more[0].map((r) => r.user_id)), odoo: new Set(more[1].map((r) => r.user_id)) };
  } catch (e) { return { slot, error: 'could not list accounts with books' }; }
  const results = [];
  // Zoho Books and Odoo are read nightly; Tally sends all day. So a Zoho / Odoo account's money is read again before
  // its update, or 10:30 repeats 02:30's figures. Started for every such account at once, before the loop: waiting
  // in turn, a Tally account ahead in the list used the budget waiting out its sync and the refresh never ran
  // (3 pm, 31 Oct 2026). Never on an account with Tally (its books are already live); the Tally waits are unchanged.
  const fresh = await newAccounts();
  const refreshing = new Map();
  if (!o.noRefresh) {
    const deadline = started + Math.max(5000, Math.min(25000, budgetMs - 20000));
    for (const u of users) {
      if (tally.has(u) || !(cloud.zoho.has(u) || cloud.odoo.has(u)) || refreshing.size >= 25) continue;
      refreshing.set(u, refreshBooks(u, { zoho: cloud.zoho.has(u), odoo: cloud.odoo.has(u), deadline }));
    }
  }
  // First messages go before everyone's updates: a new account is last in the list, and on 23 Dec 2026 the 3 pm run
  // ran out of time before reaching one. An owner already in touch costs a lookup; the updates below are unchanged.
  const greeted = new Set();
  const greet = async (u) => {
    const h = await helloOwner(u);
    if (!h.sent) return false;
    greeted.add(u);
    await logRun(u, slot, { outcome: 'sent', mode: 'on', via: h.via, to: 'owner', points: 0, message_id: h.message_id }).catch(() => {});
    results.push({ user: u, hello: true, sent: true, via: h.via });
    return true;
  };
  for (const u of users) {
    if (!fresh.has(u) || refreshing.has(u) || Date.now() - started > Math.max(30000, budgetMs / 3)) continue;
    await greet(u);
  }
  for (const u of users) {
    if (greeted.has(u)) continue;
    if (refreshing.has(u)) await refreshing.get(u);
    if (Date.now() - started > budgetMs) {
      // Say so in the account's update log, or a skipped update looks like one that never ran.
      await logRun(u, slot, { outcome: 'skipped', reason: 'Ran out of time this run; the next update carries on.' }).catch(() => {});
      results.push({ user: u, skipped: 'out of time this run' }); continue;
    }
    // A new owner Margyn has never messaged gets their first message; this run's update would only repeat it.
    if (fresh.has(u) && await greet(u)) continue;
    // A sync in progress may hold one account a little; never past this run's budget.
    try { results.push(await watchAccount(u, { slot, waitMs: Math.max(0, budgetMs - (Date.now() - started) - 20000) })); }
    catch (e) { results.push({ user: u, error: String(e.message || e).slice(0, 160) }); }
  }
  return { slot, accounts: users.length, sent: results.filter((r) => r.sent).length, results };
}

/** A Zoho / Odoo account's money, read again before its update (_zoho/sync.refreshZohoMoney, _odoo/odoo.refreshOdoo). Never throws. */
async function refreshBooks(userId, o) {
  const out = {};
  try { if (o.zoho) out.zoho = await require('../_zoho/sync').refreshZohoMoney(userId, { deadline: o.deadline }); } catch (e) { out.zoho = { refreshed: false, reason: String(e.message || e).slice(0, 120) }; }
  try { if (o.odoo && Date.now() < o.deadline) out.odoo = await require('../_odoo/odoo').refreshOdoo(userId, { deadline: o.deadline }); } catch (e) { out.odoo = { refreshed: false, reason: String(e.message || e).slice(0, 120) }; }
  // This instance's copy of the books is now behind: the update reads what just came in.
  if ((out.zoho && out.zoho.refreshed) || (out.odoo && out.odoo.refreshed)) { try { require('./dataLayer/books').forgetBooks(userId); } catch (e) { /* the stamp check catches it */ } }
  return out;
}

/** Owner choices from the app: mode, mute / unmute a finding or a whole kind. */
async function setMode(userId, mode) {
  if (!MODES.includes(mode)) throw new Error('mode must be one of ' + MODES.join(', '));
  const p = await prefsOf(userId);
  const prefs = Object.assign({}, (p && p.preferences) || {});
  prefs.margyn_watch = Object.assign({}, prefs.margyn_watch || {}, { mode, changed_at: new Date().toISOString() });
  await updateRows('profiles', `id=eq.${userId}`, { preferences: prefs });
  return mode;
}
async function mute(userId, { key, kind, unmute }) {
  if (kind) {
    await insertRows('margyn_signals', [{ user_id: userId, key: 'mute:' + kind, kind, status: unmute ? 'resolved' : 'muted', title: 'Muted: ' + kind, last_seen: new Date().toISOString() }], { onConflict: 'user_id,key', merge: true });
    return { kind, muted: !unmute };
  }
  if (key) {
    await updateRows('margyn_signals', `user_id=eq.${userId}&key=eq.${encodeURIComponent(key)}`, { status: unmute ? 'open' : 'muted' });
    return { key, muted: !unmute };
  }
  throw new Error('key or kind required');
}
async function signals(userId) {
  const p = await prefsOf(userId);
  let rows = [];
  try { rows = await selectRows('margyn_signals', `select=key,kind,severity,impact,title,detail,action,ask,status,first_seen,last_seen,last_sent_at,sent_count,sent_via,sent_to&user_id=eq.${userId}&order=last_seen.desc&limit=200`); }
  catch (e) { return { mode: modeOf(p), ready: false, note: 'Run the Margyn Watch SQL to keep a history of what Margyn noticed.' }; }
  return {
    mode: modeOf(p), ready: true,
    has_number: !!p.whatsapp_phone,
    // So the switch can say exactly whose phone "On" texts, e.g. "Mihir's WhatsApp (…4000)".
    owner_name: firstNameOf(p), owner_phone_end: p.whatsapp_phone ? digits(p.whatsapp_phone).slice(-4) : null,
    preview_available: !!process.env.MARGYN_WATCH_PREVIEW_PHONE,
    template_ready: !!(process.env.WHATSAPP_TEMPLATE_UPDATE || process.env.WHATSAPP_TEMPLATE_ALERT || process.env.WHATSAPP_TEMPLATE_ALERT_V2),
    // Whether each update actually arrived (null = delivery tracking not set up yet).
    deliveries: await deliveries.recent(userId, 60),
    // Every scheduled run in the last 8 days: sent, stayed quiet (and why), or couldn't go.
    runs: await runs(userId),
    signals: rows.filter((r) => !/^(snap|run):/.test(String(r.key)))
  };
}

/**
 * The first message to a team member whose WhatsApp was just linked (21 Nov 2026), so they never have to find
 * and save Margyn's number: the business's morning update, worked out read-only (the preview path: records
 * nothing, uses up no point), with their first name. In an open chat it goes as text; otherwise as the approved
 * Utility numbers template (WHATSAPP_TEMPLATE_UPDATE), and any reply brings the full update (watch_pending), the
 * same as the owner's. Follows the account's send setting (sendGuard; a linked team member counts as the
 * account's own). Never throws: { sent, via?, reason? }.
 */
/**
 * The owner's morning / evening update, reworded for a team member who has it switched on in People (Opening Bell =
 * morning, Closing Bell = evening; 23 Nov 2026: the switches existed but nothing read them). "Good morning Yash."
 * and the business's books, not "your". STOP ALERTS from a member turns off only their own updates. Pure.
 */
function memberUpdateText(text, { firstName, company }) {
  const co = shortCompany(company);
  const poss = /s$/i.test(co) ? co + "'" : co + "'s";
  return String(text || '')
    .replace(/^(Good (?:morning|afternoon|evening))[^.\n]*\./, `$1${firstName ? ' ' + firstName : ''}.`)
    .replace(/^(Good [^\n]*?\.\s*)Your /, `$1${poss} `)
    .replace(/^(Good [^\n]*?\.\s*)From your /, `$1From ${poss} `)
    .replace(/ I'll check back this evening on what moved\./, '')
    .replace(/ Reply STOP ALERTS to pause these\./, ' Reply STOP ALERTS to stop getting these.')
    .trim();
}
const MEMBER_SLOT_KEY = { morning: 'opening_bell', evening: 'closing_bell' };
/** Team numbers on this account with the slot's switch on (never the primary number: that's the owner's own send). */
async function membersFor(userId, slot) {
  const key = MEMBER_SLOT_KEY[slot];
  if (!key) return [];
  const rows = await selectRows('business_stakeholders',
    `select=id,name,phone,is_primary,whatsapp_access,permissions&business_id=eq.${userId}&permissions->>${key}=eq.true&limit=20`).catch(() => []);
  return rows.filter((r) => !r.is_primary && r.whatsapp_access && digits(r.phone));
}
/**
 * Send this morning's / evening's update to the team members who asked for it. Zoho Books / Odoo only for now:
 * Tally accounts (Mihir's) get exactly what they had. Never touches the owner's signal state or snapshots.
 */
async function sendToMembers(userId, { slot, ownerTo, build, company, ctx, now }) {
  if (!MEMBER_SLOT_KEY[slot]) return [];
  if (String(ctx.source || '') === 'tally' || /tally/i.test(String(ctx.source_name || ''))) return [];
  const owner = digits(ownerTo);
  const out = [];
  for (const m of await membersFor(userId, slot)) {
    const to = digits(m.phone);
    if (!to || to === owner) continue;
    const firstName = String(m.name || '').trim().split(/\s+/)[0] || null;
    const raw = build(firstName);
    if (!raw) continue;
    const text = memberUpdateText(raw, { firstName, company });
    let sent = null, via = null;
    if (await sessionOpen(to, now)) {
      sent = await bsp.sendText({ to, text });
      if (sent && sent.ok) via = 'session';
    }
    if (!via && process.env.WHATSAPP_TEMPLATE_UPDATE) {
      sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_UPDATE, params: updateParams({ text: raw }, { company, firstName, slot, now }) });
      if (sent && sent.ok) { via = 'template'; await savePending(to, userId, text); }
    }
    if (!via) { out.push({ to_end: to.slice(-4), sent: false, reason: (sent && sent.blocked) ? 'sends are off' : (sent && sent.error) ? String(sent.error).slice(0, 80) : 'not sent' }); continue; }
    await deliveries.record({ messageId: sent.messageId, userId, kind: 'watch', to, sentTo: 'member', keys: [] });
    await insertRows('whatsapp_conversations', [{ profile_id: userId, role: 'assistant', content: text, tool_calls: null, wa_message_id: sent.messageId || null, from_phone: to }])
      .catch(() => {});
    out.push({ to_end: to.slice(-4), sent: true, via });
  }
  return out;
}
/**
 * A hand-written update to one team member (Ops Console, founder only; 23 Nov 2026). Outside WhatsApp's 24-hour
 * window only an approved template can go, so the founder fills the numbers template's six blanks (name, which
 * update, Balances, Money in and out, Coming up, Needs your attention); inside it, the same lines go as plain text.
 * Any reply brings that member's full update. `resetComparison` clears the saved morning / last readings so the next
 * scheduled update states the figures instead of comparing with books that have since been refreshed.
 */
const NOTE_LABELS = ['Balances', 'Money in and out', 'Coming up', 'Needs your attention'];
function memberNoteText(params) {
  const p = params.map((x) => String(x));
  return `Hi ${p[0]}, this is your Margyn account update (${p[1]}).\n\n` + NOTE_LABELS.map((l, i) => `*${l}*\n${p[i + 2]}`).join('\n\n') +
    '\n\nReply to this message for the full update or to ask about any figure.';
}
function checkNoteParams(params) {
  if (!Array.isArray(params) || params.length !== 6) return 'Six values needed: name, which update, Balances, Money in and out, Coming up, Needs your attention.';
  for (let i = 0; i < 6; i++) {
    const v = String(params[i] == null ? '' : params[i]);
    if (!v.trim()) return `Value ${i + 1} is empty.`;
    if (/[\r\n\t]/.test(v) || / {4,}/.test(v)) return `Value ${i + 1} has a line break, tab or long run of spaces (WhatsApp refuses those).`;
    if (v.length > (i < 2 ? 60 : 220)) return `Value ${i + 1} is too long (${v.length} characters, at most ${i < 2 ? 60 : 220}).`;
  }
  if (memberNoteText(params).length > 1000) return 'The whole message is over WhatsApp\'s 1,024-character limit; shorten a value.';
  return null;
}
/** The six lines, pre-filled from this member's update right now (read-only), for the founder to edit and send. */
async function draftMemberNote(accountId, stakeholderId, { now } = {}) {
  const m = (await selectRows('business_stakeholders', `select=id,name,phone,is_primary,whatsapp_access&id=eq.${stakeholderId}&business_id=eq.${accountId}&limit=1`).catch(() => []))[0];
  if (!m) return { error: 'No such person on that account.' };
  if (m.is_primary || !m.whatsapp_access || !digits(m.phone)) return { error: 'Only a team member with WhatsApp access, not the main number.' };
  const firstName = String(m.name || '').trim().split(/\s+/)[0] || 'there';
  const res = await require('./sendGuard').runAsAccount(accountId, () => watchAccountInner(accountId, { previewOnly: true, slot: 'morning', mode: 'on', firstName, now }));
  if (!res || res.skipped || !res.text) return { error: res && res.skipped ? 'This business has no books to read yet.' : 'Nothing to say from the books right now.' };
  const params = updateParams({ text: res.text }, { company: res.company, firstName, slot: 'morning', now });
  const day = new Date((now ? new Date(now).getTime() : Date.now()) + 5.5 * 3600000);
  const h = day.getUTCHours();
  params[1] = `${shortCompany(res.account_name || res.company)}, ${day.getUTCDate()} ${MON[day.getUTCMonth()]}, ${h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'}`.slice(0, 60);
  const open = await sessionOpen(m.phone, now);
  return { name: m.name || null, to_end: digits(m.phone).slice(-4), chat_open: open, params, labels: ['First name', 'Which update', ...NOTE_LABELS] };
}
async function sendMemberNote(accountId, stakeholderId, { params, dryRun, resetComparison, now } = {}) {
  const bad = checkNoteParams(params);
  if (bad) return { sent: false, error: bad };
  const params6 = params.map((x) => String(x).trim());
  const m = (await selectRows('business_stakeholders', `select=id,business_id,name,phone,is_primary,whatsapp_access&id=eq.${stakeholderId}&business_id=eq.${accountId}&limit=1`).catch(() => []))[0];
  if (!m) return { sent: false, error: 'No such person on that account.' };
  if (m.is_primary || !m.whatsapp_access || !digits(m.phone)) return { sent: false, error: 'Only a team member with WhatsApp access, not the main number.' };
  const to = digits(m.phone);
  const open = await sessionOpen(to, now);
  const text = memberNoteText(params6);
  if (dryRun) return { sent: false, dry_run: true, via: open ? 'session' : 'template', to_end: to.slice(-4), text };
  if (!open && !process.env.WHATSAPP_TEMPLATE_UPDATE) return { sent: false, error: 'No open chat and no update template set.' };
  const guard = require('./sendGuard');
  return guard.runAsAccount(accountId, async () => {
    // The full update a reply brings, in the member's words (Hi / the business's books), read-only.
    let full = null;
    try {
      const res = await watchAccountInner(accountId, { previewOnly: true, slot: 'morning', mode: 'on', firstName: params6[0], now });
      if (res && res.text) full = memberUpdateText(res.text, { firstName: params6[0], company: res.account_name || res.company });
    } catch (e) { /* the note still goes */ }
    const sent = open ? await bsp.sendText({ to, text }) : await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_UPDATE, params: params6 });
    if (!sent || !sent.ok) return { sent: false, error: sent && sent.blocked ? 'Sends are off for this account.' : String((sent && sent.error) || 'WhatsApp did not take it').slice(0, 160) };
    if (!open && full) await savePending(to, accountId, full);
    await deliveries.record({ messageId: sent.messageId, userId: accountId, kind: 'note', to, sentTo: 'member', keys: [] });
    await insertRows('whatsapp_conversations', [{ profile_id: accountId, role: 'assistant', content: text, tool_calls: null, wa_message_id: sent.messageId || null, from_phone: to }]).catch(() => {});
    let reset = false;
    if (resetComparison) {
      try { await deleteRows('margyn_signals', `user_id=eq.${accountId}&key=in.(${SNAP_KEYS.map(encodeURIComponent).join(',')})`); reset = true; } catch (e) { /* says so */ }
    }
    return { sent: true, via: open ? 'session' : 'template', to_end: to.slice(-4), message_id: sent.messageId || null, full_update_on_reply: !open && !!full, comparison_reset: reset };
  });
}

/** STOP ALERTS / START ALERTS from a team member: only their own morning + evening updates. */
async function setMemberUpdates(stakeholderId, on) {
  const r = (await selectRows('business_stakeholders', `select=id,permissions&id=eq.${stakeholderId}&limit=1`))[0];
  if (!r) throw new Error('not found');
  const permissions = Object.assign({}, r.permissions || {}, { opening_bell: !!on, closing_bell: false });
  await updateRows('business_stakeholders', `id=eq.${stakeholderId}`, on ? { permissions, bell_consent_at: new Date().toISOString() } : { permissions });
}

/**
 * The update, reworded as a first hello to someone just added: who Margyn is, which business, what they can do;
 * "Good morning" only fits at 7:30 am, and the scheduled-update promises (evening check-in, STOP ALERTS) are the
 * owner's, not theirs. Pure.
 */
function welcomeText(text, { firstName, company, role, owner }) {
  const co = shortCompany(company);
  const poss = /s$/i.test(co) ? co + "'" : co + "'s";
  const intro = owner
    ? `Hi ${firstName || 'there'}, I'm Margyn. I've read ${poss} books, so you can ask me about them here any time, by text or voice note. Here's where it stands.`
    : `Hi ${firstName || 'there'}, I'm Margyn. You've been added to ${co} on Margyn${role ? ' as ' + role : ''}, so you can ask me about its books here any time, by text or voice note. Here's where it stands.`;
  return String(text || '')
    .replace(/^Good (morning|afternoon|evening)[^.]*\.\s*/, intro + '\n\n')
    .replace(/^(Hi [^\n]*?Here's where it stands\.\n\n)Your /, `$1${poss} `)
    .replace(/^(Hi [^\n]*?Here's where it stands\.\n\n)From your /, `$1From ${poss} `)
    .replace(/ I'll check back this evening on what moved\./, '')
    .replace(/ Reply STOP ALERTS to pause these\./, '')
    .trim();
}
/** WHATSAPP_TEMPLATE_WELCOME (WHATSAPP-TEMPLATES-MASTER.md §F): name, business, role, where it stands. One line each. */
function welcomeParams(text, { firstName, company, role, now }) {
  const balances = updateParams({ text }, { company, firstName, slot: 'welcome', now })[2];
  const one = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  return [one(firstName || 'there', 30), one(shortCompany(company), 60), one(role || 'a team member', 30), one(balances, 300)];
}

async function welcomeMember(userId, { to, firstName, role, now, owner } = {}) {
  if (!digits(to)) return { sent: false, reason: 'no number' };
  try {
    const guard = require('./sendGuard');
    guard.forget(userId);   // the number was just linked: re-read who counts as this account's own
    return await guard.runAsAccount(userId, async () => {
      const res = await watchAccountInner(userId, { previewOnly: true, slot: 'morning', mode: 'on', firstName, now });
      if (!res || res.skipped || !res.text) return { sent: false, reason: res && res.skipped ? 'no books yet' : 'nothing to send' };
      const raw = res.text;
      const business = res.account_name || res.company;   // the name they see in the app's business switcher
      const text = welcomeText(raw, { firstName, company: business, role, owner })
        + (owner ? '\n\nWant a short update like this every morning? Just say "send me morning updates".' : '');
      let sent = null, via = null;
      if (await sessionOpen(to, now)) {
        sent = await bsp.sendText({ to, text });
        if (sent && sent.ok) via = 'session';
      }
      // A proper hello once its template is approved; until then the numbers template, which already works.
      if (!via && !owner && process.env.WHATSAPP_TEMPLATE_WELCOME) {   // its words are for someone added to a team
        sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_WELCOME, params: welcomeParams(raw, { firstName, company: business, role, now }) });
        if (sent && sent.ok) via = 'template';
      }
      if (!via && process.env.WHATSAPP_TEMPLATE_UPDATE) {
        sent = await bsp.sendTemplate({ to, templateId: process.env.WHATSAPP_TEMPLATE_UPDATE, params: updateParams({ text: raw }, { company: res.company, firstName, slot: 'welcome', now }) });
        if (sent && sent.ok) via = 'template';
      }
      if (sent && sent.blocked) return { sent: false, reason: 'sends are off for this account' };
      if (!via) return { sent: false, reason: process.env.WHATSAPP_TEMPLATE_UPDATE ? 'WhatsApp did not take it' : 'no update template set' };
      if (via === 'template') await savePending(to, userId, text);
      await deliveries.record({ messageId: sent.messageId, userId, kind: 'welcome', to, sentTo: owner ? 'owner' : 'member', keys: [] });
      // In this number's thread, so a reply has the context.
      await insertRows('whatsapp_conversations', [{ profile_id: userId, role: 'assistant', content: text, tool_calls: null, wa_message_id: sent.messageId || null, from_phone: digits(to) }])
        .catch(() => insertRows('whatsapp_conversations', [{ profile_id: userId, role: 'assistant', content: text }]).catch(() => {}));
      return { sent: true, via, message_id: sent.messageId || null };
    });
  } catch (e) {
    console.error('[watch] welcome failed', String(e.message || e).slice(0, 160));
    return { sent: false, reason: 'could not read the books' };
  }
}

/**
 * The first message to a new account's owner (22 Dec 2026): until now only invited team members got one, and an
 * owner heard nothing until they switched the updates on. Goes once their number and their books are both in.
 * Once per number, ever: a number Margyn has already messaged or heard from (on any account) never gets it, and if
 * that can't be checked nothing goes. Never throws: { sent, via?, reason? }.
 */
async function helloOwner(userId, { now } = {}) {
  try {
    const p = (await selectRows('profiles', `select=whatsapp_phone,preferences&id=eq.${userId}&limit=1`))[0];
    const to = digits(p && p.whatsapp_phone);
    if (!to) return { sent: false, reason: 'no number' };
    const [before, talked] = await Promise.all([
      selectRows('wa_deliveries', `select=message_id&to_phone=eq.${to}&limit=1`),
      selectRows('whatsapp_conversations', `select=role&from_phone=eq.${to}&limit=1`)
    ]);
    if (before.length || talked.length) return { sent: false, reason: 'already in touch' };
    if (!(await settled(userId, 0, now))) return { sent: false, reason: 'still reading the books' };
    const prim = (await selectRows('business_stakeholders', `select=name&business_id=eq.${userId}&is_primary=eq.true&limit=1`).catch(() => []))[0];
    const named = prim && prim.name && prim.name !== 'Owner' ? String(prim.name).trim().split(/\s+/)[0] : null;
    // Saving the number and a scheduled run can land together: only one of them sends.
    if (!(await require('./cronOnce').claim('owner-hello-' + userId))) return { sent: false, reason: 'already being sent' };
    const r = await welcomeMember(userId, { to, firstName: named || firstNameOf(p), now, owner: true });
    // Nothing went, so give the day's lock back: on 23 Dec 2026 a 7:30 run with no books yet held it, and the first
    // message couldn't go once the books came in. Kept when it broke midway ('could not read the books'): it may have gone.
    if (!r.sent && r.reason !== 'could not read the books') await require('./cronOnce').release('owner-hello-' + userId);
    return r;
  } catch (e) {
    console.error('[watch] owner hello failed', String(e.message || e).slice(0, 160));
    return { sent: false, reason: 'could not check' };
  }
}
/** Accounts whose books were connected in the last week: the only ones a scheduled run may say hello to. */
const HELLO_DAYS = 7;
async function newAccounts(now) {
  const since = (now ? +new Date(now) : Date.now()) - HELLO_DAYS * DAY;
  const lists = await Promise.all([
    selectRows('tally_installs', 'select=user_id,created_at&status=eq.active&limit=500').catch(() => []),
    selectRows('zoho_organizations', 'select=user_id,created_at&status=eq.active&limit=500').catch(() => []),
    selectRows('connector_credentials', 'select=user_id,created_at&connector_type=eq.odoo&disconnected_at=is.null&limit=500').catch(() => [])
  ]);
  return new Set([].concat(...lists).filter((r) => r.user_id && r.created_at && Date.parse(r.created_at) >= since).map((r) => r.user_id));
}

module.exports = { helloOwner, newAccounts, peekPending, draftMemberNote, sendMemberNote, memberNoteText, checkNoteParams, memberUpdateText, sendToMembers, setMemberUpdates, welcomeMember, welcomeText, welcomeParams, firstNameOf, refreshBooks, runs, logRun, headlineParams, updateParams, watchAccount, runWatchAll, setMode, mute, signals, choose, compose, templateParams, teaserParams, takePending, modeOf, isDeadline, MODES, COOLDOWN_DAYS };
