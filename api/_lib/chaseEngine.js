/**
 * _lib/chaseEngine.js
 * Deterministic cadence + escalation logic for the WhatsApp Chase Agent, plus
 * inbound-reply intent classification.
 *
 * Design rules (see WHATSAPP-CHASE-AGENT-PLAN.md):
 *   - Cadence and escalation are RULE-BASED, not agent-reasoned — the founder
 *     can see exactly why chase N fired. Claude is used only to classify an
 *     ambiguous reply (and only when CHASE_AGENT_CLASSIFIER=on).
 *   - The opening message of every chase is outside a 24h session window, so it
 *     MUST be a pre-approved Utility template. Tone presets map to template
 *     variants, never to free text.
 *
 * Zero-npm: plain Date math + fetch() only. CommonJS to match _lib/supabaseRest.js.
 */

const { callClaude, textOf } = require('./claude');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */
const DEFAULT_CONFIG = {
  enabled: false,
  tone_preset: 'friendly',          // friendly | neutral | firm | formal (v1 ships friendly + firm)
  escalation_steepness: 'standard', // gentle | standard | firm
  days_before_due: [3],
  days_after_due: [3, 7, 14],
  max_chases: 4,
  send_window_ist: [10, 18],        // [startHour, endHour] local IST
  min_spacing_days: 3,
  auto_include: 'overdue_only',     // overdue_only | all_open
  min_amount: 0,
  opt_out: [],                      // customer phone numbers (digits) to never contact
  per_segment: null,                // v2 hook — always null in v1
  include_connectors: false         // true = also chase Tally/Zoho/Odoo receivables (off unless set per account)
};

function mergeConfig(raw) {
  const c = Object.assign({}, DEFAULT_CONFIG, raw || {});
  if (!Array.isArray(c.days_before_due)) c.days_before_due = DEFAULT_CONFIG.days_before_due.slice();
  if (!Array.isArray(c.days_after_due)) c.days_after_due = DEFAULT_CONFIG.days_after_due.slice();
  if (!Array.isArray(c.send_window_ist) || c.send_window_ist.length !== 2) c.send_window_ist = [10, 18];
  if (!Array.isArray(c.opt_out)) c.opt_out = [];
  c.max_chases = Math.max(1, Math.min(8, Number(c.max_chases) || 4));
  c.min_spacing_days = Math.max(1, Number(c.min_spacing_days) || 3);
  c.min_amount = Math.max(0, Number(c.min_amount) || 0);
  return c;
}

/* ------------------------------------------------------------------ */
/* Cadence                                                             */
/* ------------------------------------------------------------------ */
/**
 * Day offsets, relative to the due date, at which each successive chase fires.
 * Negative = before due. Sorted ascending, capped at max_chases.
 */
function chaseOffsets(config) {
  const c = mergeConfig(config);
  const before = c.days_before_due.map((d) => -Math.abs(Number(d) || 0));
  const after = c.days_after_due.map((d) => Math.abs(Number(d) || 0));
  const all = before.concat(after).filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => a - b);
  return all.slice(0, c.max_chases);
}

function atSendWindowStart(dateMs, config) {
  const c = mergeConfig(config);
  // Convert to IST, set to the window's start hour, convert back to UTC ms.
  const ist = new Date(dateMs + IST_OFFSET_MS);
  ist.setUTCHours(c.send_window_ist[0], 0, 0, 0);
  return ist.getTime() - IST_OFFSET_MS;
}

/**
 * When should chase #(chaseIndex) go out? chaseIndex is 0-based
 * (0 = the first chase). Returns a Date, or null if the sequence is exhausted.
 *
 * @param {string|Date|null} dueDate
 * @param {number} chaseIndex        how many chases have already been sent
 * @param {object} config
 * @param {Date|number} [lastChaseAt] enforces min_spacing_days
 */
function nextChaseAt(dueDate, chaseIndex, config, lastChaseAt) {
  const c = mergeConfig(config);
  if (chaseIndex >= c.max_chases) return null;

  const offsets = chaseOffsets(c);
  const now = Date.now();
  let targetMs;

  const due = dueDate ? Date.parse(String(dueDate).slice(0, 10) + 'T00:00:00Z') : NaN;

  if (!Number.isNaN(due)) {
    if (chaseIndex >= offsets.length) return null;
    targetMs = due + offsets[chaseIndex] * DAY_MS;
  } else {
    // No due date — space chases evenly from now/last chase.
    const base = lastChaseAt ? +new Date(lastChaseAt) : now;
    targetMs = chaseIndex === 0 ? now : base + c.min_spacing_days * DAY_MS;
  }

  targetMs = atSendWindowStart(targetMs, c);

  // Never schedule inside the min-spacing shadow of the previous chase.
  if (lastChaseAt) {
    const floor = +new Date(lastChaseAt) + c.min_spacing_days * DAY_MS;
    if (targetMs < floor) targetMs = atSendWindowStart(floor, c);
  }
  return new Date(targetMs);
}

function withinSendWindow(config, when) {
  const c = mergeConfig(config);
  const hourIst = new Date((+ (when || new Date())) + IST_OFFSET_MS).getUTCHours();
  return hourIst >= c.send_window_ist[0] && hourIst < c.send_window_ist[1];
}

/* ------------------------------------------------------------------ */
/* Escalation tier + template selection                               */
/* ------------------------------------------------------------------ */
const TIERS = ['pre_due', 'due', 'overdue_1', 'overdue_2', 'final'];

// chase # (0-based) -> tier, by steepness. Layered on top of the tone preset:
// a firmer steepness climbs the urgency ladder faster, it does not change the
// wording tone.
const STEEPNESS_SEQ = {
  gentle:   ['pre_due', 'due', 'overdue_1', 'overdue_2', 'final'],
  standard: ['pre_due', 'overdue_1', 'overdue_2', 'final', 'final'],
  firm:     ['due', 'overdue_1', 'overdue_2', 'final', 'final']
};

function daysOverdue(dueDate, when) {
  const due = dueDate ? Date.parse(String(dueDate).slice(0, 10) + 'T00:00:00Z') : NaN;
  if (Number.isNaN(due)) return null;
  return Math.floor(((+ (when || new Date())) - due) / DAY_MS);
}

/**
 * @param {number} chaseIndex   0-based
 * @param {string|null} dueDate
 * @param {object} config
 * @param {number} [bumps]      broken-promise escalations to add on top
 */
function resolveTier(chaseIndex, dueDate, config, bumps) {
  const c = mergeConfig(config);
  const seq = STEEPNESS_SEQ[c.escalation_steepness] || STEEPNESS_SEQ.standard;
  let tier = seq[Math.min(chaseIndex, seq.length - 1)];

  const od = daysOverdue(dueDate, new Date());
  const overdue = od === null ? true : od > 0;
  if (!overdue) return 'pre_due';
  if (tier === 'pre_due') tier = 'due';

  let idx = TIERS.indexOf(tier);
  idx = Math.min(TIERS.length - 1, idx + (Number(bumps) || 0));
  return TIERS[idx];
}

function bumpTier(tier) {
  const idx = TIERS.indexOf(tier);
  if (idx < 0) return 'overdue_1';
  return TIERS[Math.min(TIERS.length - 1, idx + 1)];
}

/**
 * tone preset + tier -> approved template NAME. v1 ships two tone variants
 * (friendly, firm); pre_due and final are shared / tone-independent.
 * Total: 8 templates.
 */
function templateName(tier, tonePreset) {
  if (tier === 'pre_due') return 'chase_pre_due';
  if (tier === 'final') return 'chase_final';
  const tone = (tonePreset === 'firm' || tonePreset === 'formal') ? 'firm' : 'friendly';
  return `chase_${tier}_${tone}`;
}

/** Resolve a template NAME to its Gupshup template id from the environment. */
function templateIdFor(name) {
  return process.env['WHATSAPP_TEMPLATE_' + String(name).toUpperCase()] || null;
}

/* ------------------------------------------------------------------ */
/* Template body params + local render (for the timeline UI)          */
/* ------------------------------------------------------------------ */
// Every chase template takes the same 4 body variables, in this order.
//   {{1}} business name   {{2}} invoice ref   {{3}} amount   {{4}} timing phrase
const TEMPLATE_BODIES = {
  chase_pre_due:
    'Hi, this is a reminder on behalf of {{1}}. Invoice {{2}} for {{3}} is due {{4}}. ' +
    'Please arrange payment by the due date. Reply here if you have any questions.',
  chase_due_friendly:
    'Hi, a gentle nudge from {{1}} — invoice {{2}} for {{3}} is due {{4}}. ' +
    'Do let us know once it’s been processed. Thank you!',
  chase_due_firm:
    'This is a payment reminder on behalf of {{1}}. Invoice {{2}} for {{3}} is due {{4}}. ' +
    'Kindly ensure payment is made on time and confirm here once done.',
  chase_overdue_1_friendly:
    'Hi, following up for {{1}} on invoice {{2}} ({{3}}), now {{4}}. ' +
    'If it’s already paid, let us know the payment reference. Otherwise, please arrange it this week.',
  chase_overdue_1_firm:
    'On behalf of {{1}}: invoice {{2}} for {{3}} is {{4}}. ' +
    'Please clear this at the earliest and confirm the payment reference here.',
  chase_overdue_2_friendly:
    'Hi, invoice {{2}} for {{3}} from {{1}} is {{4}} and still showing unpaid. ' +
    'Can you share when it will be settled? Happy to sort out any issue holding it up.',
  chase_overdue_2_firm:
    'Second reminder on behalf of {{1}}: invoice {{2}} for {{3}} is {{4}}. ' +
    'Please make payment now and reply with the reference, or tell us the reason for the delay.',
  chase_final:
    'Final reminder on behalf of {{1}} regarding invoice {{2}} for {{3}}, {{4}}. ' +
    'If payment or a response isn’t received, this will be escalated to {{1}} directly. ' +
    'Please reply here to resolve it.'
};

function timingPhrase(tier, dueDate) {
  const od = daysOverdue(dueDate, new Date());
  if (tier === 'pre_due') {
    if (od === null) return 'shortly';
    return od >= 0 ? 'today' : `in ${-od} day${od === -1 ? '' : 's'}`;
  }
  // No agreed due date: ask for the payment, and never tell the customer they are so many days late.
  if (od === null) return tier === 'due' ? 'for payment' : 'pending payment';
  if (od <= 0) return 'now due';
  // The "due" templates read "is due {{4}}": a late invoice there is "is due and now 303 days overdue",
  // not "is due 303 days overdue" (30 Oct 2026, first Zoho chase on MARGYN DEMO).
  if (tier === 'due') return `and now ${od} day${od === 1 ? '' : 's'} overdue`;
  return `${od} day${od === 1 ? '' : 's'} overdue`;
}

function inr(n) {
  const v = Math.round(Number(n) || 0);
  return '₹' + v.toLocaleString('en-IN');
}

/**
 * Build the ordered template params + a locally rendered body for a chase.
 * @returns {{ templateName, templateId, params: string[], body: string, tier }}
 */
function buildChaseMessage({ tier, tonePreset, businessName, invoiceRef, amount, dueDate }) {
  const name = templateName(tier, tonePreset);
  const params = [
    String(businessName || 'your supplier'),
    String(invoiceRef || 'the outstanding invoice'),
    inr(amount),
    timingPhrase(tier, dueDate)
  ];
  const tpl = TEMPLATE_BODIES[name] || TEMPLATE_BODIES.chase_due_friendly;
  const body = tpl.replace(/\{\{(\d)\}\}/g, (_, d) => params[Number(d) - 1] || '');
  return { templateName: name, templateId: templateIdFor(name), params, body, tier };
}

/* ------------------------------------------------------------------ */
/* Inbound reply — rule-based intent classification                   */
/* ------------------------------------------------------------------ */
const RE = {
  opt_out: /\b(stop|unsubscribe|do not (?:message|contact|text)|don'?t (?:message|contact|text) me|opt ?out|remove me)\b/i,
  disputed: /\b(not received|haven'?t received|did ?n'?t (?:order|receive|get)|wrong amount|incorrect amount|already paid this|double ?charged|dispute|short (?:supply|paid|shipped)|quality (?:issue|problem)|defect|return(?:ed)?|credit note)\b/i,
  wrong_contact: /\b(wrong (?:number|person|contact)|not (?:my|our) (?:account|bill|invoice|company)|who is this|who'?s this|don'?t know (?:this|you|them)|no such (?:account|company)|you have the wrong)\b/i,
  out_of_office: /\b(out of (?:the )?office|on leave|o\.?o\.?o\.?|away (?:from|until)|will be back|annual leave|auto[- ]?reply|currently unavailable)\b/i,
  paid_claim: /\b(paid|payment (?:made|done|sent|released|processed)|have paid|已付|transfer(?:red|ed)?(?: it| the amount)?|remitted|cleared (?:it|this|the (?:amount|invoice|bill))|settled (?:it|this)|neft|imps|rtgs|upi|utr|payment ref)\b/i,
  promise_to_pay: /\b(will (?:pay|clear|settle|process|release|transfer)|going to pay|shall pay|pay(?:ing)? (?:it|this|you)?(?: by| on| tomorrow| next| soon| shortly)|process(?:ing)? (?:it|the payment|payment)|clear(?:ing)? (?:it|this) (?:by|on|soon|shortly)|by (?:tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|next month|end of|eom|eow|\d)|in (?:a|the next) (?:day|week|couple)|give me (?:a|some) (?:day|time)|early next week|by month ?end)\b/i
};

// "Haven't paid yet", "not paid", "payment pending", "abhi nahi diya": the word "paid" is there but it says the
// opposite. Before 6 Dec 2026 these were read as paid and the reminders stopped.
const NOT_PAID = /\b(not|(?:have|has|had|did|do|does|was|were|is|are|wo|ca|could|would|should)n'?t|never|yet to|still to|nahi|nahin|nhi|na)\b[\w\s'-]{0,20}\b(paid|pay|payment|transfer\w*|clear\w*|settled?|remitted|diya|kiya|hua|bheja)\b|\b(paid|payment|transfer)\b[\w\s'-]{0,12}\b(pending|not (done|made|sent|yet)|nahi|nahin|nhi)\b|\bunpaid\b|\b(abhi|still) (nahi|nahin|nhi|not)\b/i;

function classifyReplyIntent(text) {
  const t = String(text || '').trim();
  if (!t) return { intent: 'unclear', promise_date: null, promise_amount: null, classified_by: 'rule' };

  let intent = 'unclear';
  if (RE.opt_out.test(t)) intent = 'opt_out';
  else if (RE.disputed.test(t)) intent = 'disputed';
  else if (RE.wrong_contact.test(t)) intent = 'wrong_contact';
  else if (RE.out_of_office.test(t)) intent = 'out_of_office';
  else if (RE.paid_claim.test(t) && !NOT_PAID.test(t)) intent = 'paid_claim';
  else if (RE.promise_to_pay.test(t)) intent = 'promise_to_pay';

  const promise_date = (intent === 'promise_to_pay' || intent === 'paid_claim') ? parsePromiseDate(t) : null;
  const promise_amount = parseAmount(t);
  return { intent, promise_date, promise_amount, classified_by: 'rule' };
}

function isoDate(d) {
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0');
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Best-effort natural-language date parse. Returns 'YYYY-MM-DD' or null. */
function parsePromiseDate(text, now) {
  const t = String(text || '').toLowerCase();
  const base = new Date((now ? new Date(now) : new Date()).getTime() + 5.5 * 3600000);   // the day in India
  const today = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));

  const add = (days) => { const d = new Date(today); d.setUTCDate(d.getUTCDate() + days); return isoDate(d); };

  if (/\btoday\b|\btonight\b|\bright now\b|\bwithin the hour\b/.test(t)) return add(0);
  if (/\bday after (?:tomorrow|tmrw)\b|\bparso[n]?\b/.test(t)) return add(2);
  if (/\btomorrow\b|\btmrw\b|\bnext day\b/.test(t)) return add(1);

  let m = t.match(/\bin (\d{1,2}) (day|days|week|weeks)\b/);
  if (m) return add(Number(m[1]) * (/week/.test(m[2]) ? 7 : 1));

  if (/\bend of (?:the )?week\b|\beow\b|\bby friday\b/.test(t)) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7));
    return isoDate(d);
  }
  if (/\bend of (?:the )?month\b|\beom\b|\bmonth ?end\b/.test(t)) {
    return isoDate(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)));
  }
  if (/\bnext week\b|\bearly next week\b/.test(t)) return add(7);
  if (/\bnext month\b/.test(t)) return isoDate(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)));

  m = t.match(/\b(?:by|on|this|next|coming) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (m) {
    const target = WEEKDAYS.indexOf(m[1]);
    const d = new Date(today);
    let delta = (target - d.getUTCDay() + 7) % 7;
    if (delta === 0) delta = 7;
    if (/next/.test(m[0]) && delta < 7) delta += 7;
    d.setUTCDate(d.getUTCDate() + delta);
    return isoDate(d);
  }

  // "2 Sep", "Sep 2", "2 September 2026", "2nd sept"
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/) ||
      t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (m) {
    let day, mon;
    if (/^\d/.test(m[1])) { day = Number(m[1]); mon = MONTHS.indexOf(m[2].slice(0, 3)); }
    else { mon = MONTHS.indexOf(m[1].slice(0, 3)); day = Number(m[2]); }
    if (mon >= 0 && day >= 1 && day <= 31) {
      let year = today.getUTCFullYear();
      let d = new Date(Date.UTC(year, mon, day));
      if (d < today) d = new Date(Date.UTC(year + 1, mon, day));
      return isoDate(d);
    }
  }

  // "15/09", "15-09-2026", "15.09"
  m = t.match(/\b(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?\b/);
  if (m) {
    const day = Number(m[1]), mon = Number(m[2]) - 1;
    let year = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : today.getUTCFullYear();
    if (mon >= 0 && mon <= 11 && day >= 1 && day <= 31) {
      let d = new Date(Date.UTC(year, mon, day));
      if (!m[3] && d < today) d = new Date(Date.UTC(year + 1, mon, day));
      return isoDate(d);
    }
  }

  // "by the 15th", "on 15" (day-of-month only)
  m = t.match(/\b(?:by|on|before) (?:the )?(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (m) {
    const day = Number(m[1]);
    if (day >= 1 && day <= 31) {
      let d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), day));
      if (d < today) d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, day));
      return isoDate(d);
    }
  }
  return null;
}

/** Pull a rupee amount out of "paid 45,000" / "₹45000" / "Rs. 45k". */
function parseAmount(text) {
  // A payment reference, a phone number or a date isn't an amount.
  const t = String(text || '').replace(/\b(?:utr|ref(?:erence)?|txn|transaction|cheque|chq|neft|rtgs|imps|inv(?:oice)?|bill)\b[\s.:#no-]*[a-z]*\d[\w\/-]*/gi, ' ')
    .replace(/\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b/g, ' ').replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+20\d\d\b/gi, ' ').replace(/\b\d{9,}\b/g, ' ');
  let m = t.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lac|l|cr|crore)?/i) ||
          t.match(/\b([\d,]{4,}(?:\.\d+)?)\s*(k|lakh|lac|l|cr|crore)?\b/i);
  if (!m) return null;
  let n = Number(String(m[1]).replace(/,/g, ''));
  if (Number.isNaN(n)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'k') n *= 1e3;
  else if (unit === 'l' || unit === 'lakh' || unit === 'lac') n *= 1e5;
  else if (unit === 'cr' || unit === 'crore') n *= 1e7;
  return Math.round(n);
}

/* ------------------------------------------------------------------ */
/* Optional Claude classifier — only for rule='unclear'              */
/* ------------------------------------------------------------------ */
async function classifyWithClaude(text, recentContext) {
  // On unless switched off (6 Dec 2026: the AI reads every reply alongside the rules, not only the unclear ones).
  if ((process.env.CHASE_AGENT_CLASSIFIER || 'on').toLowerCase() === 'off') return null;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  // A "classify" job: one label from a fixed list, checked against `allowed`
  // below. Haiku does this well and doesn't spend tokens thinking — on
  // Sonnet 5 the default reasoning could use up all 120 tokens and return
  // no JSON at all.
  const model = process.env.CHASE_CLASSIFIER_MODEL || 'claude-haiku-4-5-20251001';
  const system =
    'You classify a single inbound WhatsApp reply from a customer who was sent a payment reminder. ' +
    'Reply with ONLY a compact JSON object, no prose: ' +
    '{"intent": one of ["paid_claim","promise_to_pay","disputed","wrong_contact","out_of_office","opt_out","unclear"], ' +
    '"sure": 0 to 1, "promise_date": "YYYY-MM-DD" or null, "promise_amount": number or null}. ' +
    'paid_claim only when they say it IS paid; "not paid yet", "will pay" or "payment pending" are never paid_claim. ' +
    'opt_out when they ask not to be messaged. It may be English, Hindi or Hinglish. ' +
    'promise_date only when they commit to a specific pay date. Today is ' + isoDate(new Date()) + '.';
  const user = (recentContext ? 'Earlier: ' + recentContext + '\n\n' : '') + 'Reply: ' + String(text || '').slice(0, 600);

  try {
    const data = await callClaude({
      label: 'chase-classifier', job: 'classify', apiKey,
      model, max_tokens: 120, system, messages: [{ role: 'user', content: user }]
    });
    const txt = textOf(data);
    const jm = txt.match(/\{[\s\S]*\}/);
    if (!jm) return null;
    const parsed = JSON.parse(jm[0]);
    const allowed = ['paid_claim', 'promise_to_pay', 'disputed', 'wrong_contact', 'out_of_office', 'opt_out', 'unclear'];
    if (!allowed.includes(parsed.intent)) return null;
    return {
      intent: parsed.intent,
      sure: typeof parsed.sure === 'number' ? Math.max(0, Math.min(1, parsed.sure)) : 0.7,
      promise_date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.promise_date || '') ? parsed.promise_date : null,
      promise_amount: Number.isFinite(parsed.promise_amount) ? parsed.promise_amount : null,
      classified_by: 'agent'
    };
  } catch (e) {
    return null;
  }
}

/**
 * Full classification: rule pass, then Claude only if the rule pass is unsure
 * and the classifier is enabled.
 */
async function classifyReply(text, recentContext, deps) {
  const ruled = classifyReplyIntent(text);
  const ai = await ((deps && deps.classifyWithClaude) || classifyWithClaude)(text, recentContext);
  const out = Object.assign(decideReply(ruled, ai), { rules_intent: ruled.intent, ai_intent: ai ? ai.intent : null, ai_sure: ai ? ai.sure : null });
  console.log(`[chase-reader] rules=${ruled.intent} ai=${ai ? ai.intent + '/' + ai.sure : '-'} -> ${out.intent} by=${out.classified_by}`);
  return out;
}

/**
 * The AI and the rules together on a customer's reply (6 Dec 2026). Pure.
 *   - Either side reads "don't message me": stop (opt-outs are always honoured).
 *   - No AI: the rules, as before.
 *   - Both agree: that, with the AI's date / amount when the rules found none.
 *   - Rules unsure: the AI, when it is sure enough.
 *   - They disagree and one of them says "paid": unclear. The chase keeps going and the team is told;
 *     a reminder is never stopped on a "paid" only one side heard.
 *   - Any other disagreement: the AI when it is sure (it reads negation and context), else unclear.
 */
function decideReply(ruled, ai) {
  const merge = (base, by) => Object.assign({}, base, {
    promise_date: base.promise_date || (ai && ai.promise_date) || ruled.promise_date || null,
    promise_amount: base.promise_amount || (ai && ai.promise_amount) || ruled.promise_amount || null,
    classified_by: by
  });
  if (ruled.intent === 'opt_out' || (ai && ai.intent === 'opt_out' && ai.sure >= 0.6)) return merge({ intent: 'opt_out' }, ruled.intent === 'opt_out' ? 'rule' : 'agent');
  if (!ai) return ruled;
  if (ai.intent === ruled.intent) return merge({ intent: ruled.intent }, 'rule+agent');
  if (ruled.intent === 'unclear') return ai.sure >= 0.7 ? merge({ intent: ai.intent }, 'agent') : merge({ intent: 'unclear' }, 'agent_unsure');
  if (ai.intent === 'unclear') return ruled.intent === 'paid_claim' ? merge({ intent: 'unclear' }, 'disagree') : merge({ intent: ruled.intent }, 'rule');
  if (ruled.intent === 'paid_claim' || ai.intent === 'paid_claim') return merge({ intent: 'unclear' }, 'disagree');
  return ai.sure >= 0.8 ? merge({ intent: ai.intent }, 'agent') : merge({ intent: 'unclear' }, 'disagree');
}

/* ------------------------------------------------------------------ */
/* State-machine helper: given a classified reply, what changes?      */
/* ------------------------------------------------------------------ */
/**
 * Pure function — returns the patch to apply to a whatsapp_chase_targets row,
 * plus an optional short acknowledgement to text back inside the session window.
 * The caller persists the patch and sends the ack.
 */
function applyReplyToTarget(target, classified, config) {
  const c = mergeConfig(config);
  const now = new Date().toISOString();
  const patch = { last_reply_intent: classified.intent, last_reply_at: now };
  let ack = null;

  switch (classified.intent) {
    case 'opt_out':
      patch.state = 'opted_out';
      patch.resolution = 'Customer asked to stop receiving messages.';
      patch.resolved_at = now;
      patch.next_chase_at = null;
      ack = 'Understood — you won’t get any more messages from us on this. Sorry for the bother.';
      break;

    case 'paid_claim':
      patch.state = 'resolved_paid';
      patch.resolution = 'Customer says payment has been made'
        + (classified.promise_amount ? ` (${inr(classified.promise_amount)})` : '') + ' — pending confirmation.';
      patch.resolved_at = now;
      patch.next_chase_at = null;
      ack = 'Thanks for confirming — we’ll match it against the account and come back only if anything doesn’t line up.';
      break;

    case 'promise_to_pay':
      if (classified.promise_date) {
        patch.state = 'paused_promise';
        patch.promise_to_pay_date = classified.promise_date;
        if (classified.promise_amount) patch.promise_to_pay_amount = classified.promise_amount;
        // resume the day after the promised date
        const resume = new Date(Date.parse(classified.promise_date + 'T00:00:00Z') + DAY_MS);
        patch.next_chase_at = new Date(atSendWindowStart(+resume, c)).toISOString();
        ack = `Noted — we’ll expect it by ${classified.promise_date}. We’ll only follow up if it hasn’t come through by then.`;
      } else {
        patch.state = 'active';
        ack = 'Thanks — which date should we expect payment by? I’ll hold off until then.';
      }
      break;

    case 'disputed':
      patch.state = 'disputed';
      patch.resolution = 'Customer raised a dispute — needs the business to review.';
      patch.next_chase_at = null;
      ack = 'Thanks for flagging — I’ve passed this to the team to look into and they’ll be in touch.';
      break;

    case 'wrong_contact':
      patch.state = 'wrong_contact';
      patch.resolution = 'Reached the wrong number / contact.';
      patch.next_chase_at = null;
      ack = 'Apologies for the mix-up — we’ll correct our records. Please ignore the earlier message.';
      break;

    case 'out_of_office':
      // don't count it, don't change cadence
      patch.last_reply_intent = 'out_of_office';
      break;

    default: // 'unclear' / 'no_response'
      patch.state = 'active';
      ack = 'Thanks for the reply — I’ve noted it and passed it on to the team.';
      break;
  }
  return { patch, ack };
}

/* ------------------------------------------------------------------ */
/* Open receivables -> chase items (2026-10-08)                       */
/* ------------------------------------------------------------------ */
/** A stable uuid-shaped id for a connector customer, so it maps to the same chase target every day. */
function stableChaseId(src, key) {
  const h = require('crypto').createHash('sha256').update('chase|' + src + '|' + key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The reconciled receivables position (moneyModel.position(..., { withRows: true }).groups) -> what
 * Chase works on. Manual entries stay one chase per entry (their own receivables.id, as before).
 * A customer whose most trusted source is a connector (Tally, Zoho Books, Odoo) is ONE chase for the
 * whole customer: their total open from that source, the oldest due date, the oldest invoice's number
 * ("INV-12 + 3 more"). Chasing bill by bill would send one customer ten messages on the same morning.
 *
 * @returns {{ items: [{receivable_id, party, amount, due, ref, src, key}], openIds: Set<string> }}
 *   openIds also holds manual entries that sit under a connector customer, so their older chase
 *   targets are not mistaken for paid.
 */
/** Labels Margyn or Tally gives an amount with no invoice of its own: never quoted to a customer as an invoice number. */
const NOT_A_BILL = /^\(?(unspecified|carried from last year|from entries|on account|opening( balance)?)\)?$/i;
function chaseItemsFromPosition(groups) {
  const items = [], openIds = new Set();
  for (const g of groups || []) {
    for (const s of g.sources || []) {
      if (s === 'manual') for (const r of (g.by[s] && g.by[s].rows) || []) if (r.id) openIds.add(r.id);
    }
    const src = g.primary;
    const rows = ((g.by[src] && g.by[src].rows) || []).filter((r) => (Number(r.amount) || 0) > 0);
    if (!rows.length) continue;
    if (src === 'manual') {
      for (const r of rows) {
        if (!r.id) continue;
        items.push({ receivable_id: r.id, party: r.party || g.party, amount: Number(r.amount) || 0, due: r.due || null, ref: r.ref || null, src, key: g.key });
      }
      continue;
    }
    // Something late: ask for the late part. "₹10 L, 90 days overdue" for a balance with one late bill of ₹1 L isn't true.
    const late = rows.filter((r) => r.days != null && r.days < 0);
    const ask = late.length ? late : rows;
    const byDue = ask.slice().sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));
    const refs = byDue.map((r) => r.ref).filter((x) => x && !NOT_A_BILL.test(x));
    const id = stableChaseId(src, g.key), first = byDue.find((r) => r.due) || {};
    openIds.add(id);
    items.push({
      receivable_id: id,
      party: g.party,
      amount: Math.round(ask.reduce((t, r) => t + (Number(r.amount) || 0), 0) * 100) / 100,
      due: first.due || null,
      // Late by how this customer usually pays, with no agreed date (usualPay.js): fine for deciding when, never quoted to them.
      ...(ask.some((r) => r.usual != null) ? { usual: true } : {}),
      ref: refs.length ? refs[0] + (ask.length > 1 ? ` + ${ask.length - 1} more` : '') : null,
      src, key: g.key
    });
  }
  return { items, openIds };
}

/* ------------------------------------------------------------------ */
/* Preview (2026-10-29)                                                */
/* ------------------------------------------------------------------ */
// whatsapp_chases.error on a reminder an account with external sends off didn't send (status 'skipped').
const PREVIEW_NOTE = 'preview: not sent (external sends are off for this account)';
const isPreviewChase = (row) => !!row && (row.wa_message_id === 'preview-not-sent' || /^preview:/.test(String(row.error || '')));

/** A chase target's next reminder, drafted exactly as the 10:30 run would send it. Sends nothing. */
function previewNextChase(t, config, businessName) {
  const n = Number(t.chases_sent) || 0;
  const c = mergeConfig(config);
  const tier = resolveTier(n, t.due_date || null, c, Number(t.broken_promise_count) || 0);
  const msg = buildChaseMessage({ tier, tonePreset: c.tone_preset, businessName, invoiceRef: t.invoice_ref, amount: t.amount, dueDate: t.due_date });
  return {
    target_id: t.id, party: t.party_name || 'Customer', amount: Number(t.amount) || 0, due_date: t.due_date || null,
    invoice_ref: t.invoice_ref || null, has_phone: !!t.contact_phone, next_chase_at: t.next_chase_at || null,
    chase_number: n + 1, last: n + 1 > c.max_chases, tier, template_ready: !!msg.templateId, body: msg.body
  };
}

/**
 * "Remind <customer>" from the Margyn panel: the chase item for one customer. Same normalised name as Chase
 * (lower case, letters and digits), exact first, then a name that contains the other; the books' entry before a
 * manual one, then the largest. null when they owe nothing open.
 */
function pickReminderItem(items, party) {
  const k = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const q = k(party);
  if (!q) return null;
  const rank = (a, b) => (a.src === 'manual') - (b.src === 'manual') || (Number(b.amount) || 0) - (Number(a.amount) || 0);
  const open = (items || []).filter((x) => (Number(x.amount) || 0) > 0);
  const exact = open.filter((x) => k(x.party) === q).sort(rank);
  if (exact.length) return exact[0];
  const near = open.filter((x) => { const n = k(x.party); return n.length >= 3 && q.length >= 3 && (n.includes(q) || q.includes(n)); }).sort(rank);
  return near[0] || null;
}

module.exports = {
  pickReminderItem,
  PREVIEW_NOTE,
  isPreviewChase,
  previewNextChase,
  stableChaseId,
  chaseItemsFromPosition,
  DEFAULT_CONFIG,
  mergeConfig,
  chaseOffsets,
  nextChaseAt,
  withinSendWindow,
  resolveTier,
  bumpTier,
  daysOverdue,
  templateName,
  templateIdFor,
  buildChaseMessage,
  classifyReplyIntent,
  decideReply,
  NOT_PAID,
  parsePromiseDate,
  parseAmount,
  classifyReply,
  applyReplyToTarget,
  inr,
  TIERS
};
