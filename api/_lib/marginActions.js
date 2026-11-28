/**
 * _lib/marginActions.js
 * Shared "chat can act, not just narrate" layer for Ask Margyn (web chat,
 * api/ask-margyn.js) and, in a later pass, the WhatsApp agent
 * (api/_lib/whatsappAgent.js). Both channels get the same tools and the
 * same discipline: read tools return data, and the one write-shaped tool
 * (`propose_action`) never executes anything itself — it just hands back a
 * structured proposal for the human to confirm. Every actual write still
 * happens through the same code paths the app's existing buttons already
 * use (app.html), or a narrow single-purpose helper here for the few
 * actions that don't have a button yet. Nothing here moves money, and
 * nothing here executes without an explicit confirm click downstream.
 *
 * Zero-npm: plain fetch() only via _lib/supabaseRest.js. CommonJS to match
 * that file and _lib/whatsappAgent.js.
 */

const { selectRows, insertRows, updateRows } = require('./supabaseRest');
const { reviewAgentAction } = require('../reconcile');
const remindCustomer = require('./remindCustomer');

/* ------------------------------------------------------------------ */
/* Read-only lookup tools                                              */
/* ------------------------------------------------------------------ */
const READ_TOOLS = [
  {
    name: 'list_pending_import_suggestions',
    description:
      "List pending AI-imported invoices/bills/receipts awaiting the user's approve/reject decision (from the Suggestions tab, usually forwarded over WhatsApp). Read-only. Use to find 'the Acme import' or answer 'what's pending to approve'.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'list_pending_agent_actions',
    description:
      "List pending Close & Collections reconciliation proposals awaiting approve/dismiss (the Agent Queue in the Ledger tab). Read-only.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'list_open_ledger_items',
    description:
      "List OPEN self-entered receivables or payables (the app's own Quick Ledger, not Zoho/Tally), optionally filtered by a party-name search. Read-only. Use to resolve which specific row 'mark Acme's invoice paid' refers to.",
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['receivable', 'payable'] },
        party_query: { type: 'string', description: 'Optional substring of the customer/vendor name to filter by.' }
      },
      required: ['kind']
    }
  },
  {
    name: 'list_chase_targets',
    description:
      "List the customers Margyn is chasing for payment on WhatsApp, optionally filtered by state or a party-name search. Read-only. Use to resolve 'stop chasing Acme' or 'mark X's chase as paid'. With party_query it also returns reminder_check for that customer from ANY source (Tally, Zoho Books, Odoo or the app's own ledger): what they owe, whether a one-off WhatsApp reminder can go now (can_remind), and if not, the exact words to tell the user (say). Check it before offering or proposing a reminder ('chase Y', 'remind Y').",
    input_schema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['active', 'paused_promise', 'resolved_paid', 'disputed', 'wrong_contact', 'escalated_human', 'stopped', 'opted_out'] },
        party_query: { type: 'string', description: 'Optional substring of the customer name to filter by.' }
      }
    }
  },
  {
    name: 'get_chase_agent_config',
    description:
      "Get the payment-reminder (chasing) automation's status and config (cadence, tone). Read-only.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  }
];

/**
 * The one write-shaped tool. Calling it NEVER executes anything server-side
 * and never loops back to Claude — seeing this tool call ends the
 * conversation turn immediately and the caller returns { reply, actionCard }
 * instead of just { reply }. The actual write happens only after the human
 * clicks Confirm on that card, via existing app functions or one of the
 * narrow helpers below.
 */
const PROPOSE_ACTION_TOOL = {
  name: 'propose_action',
  description:
    "Call this when you've identified exactly one specific action the user wants to take and resolved it to a specific row (via the list_* tools above). This does NOT execute anything — it shows the user a confirm card. Never call this to just answer a question; only when the user is clearly asking you to change something.",
  input_schema: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: [
          'approve_suggestion', 'reject_suggestion',
          'approve_agent_action', 'dismiss_agent_action',
          'pause_chase_agent', 'resume_chase_agent', 'update_chase_agent_config',
          'mark_ledger_item_paid', 'create_ledger_item',
          'stop_chasing_party', 'mark_chase_target_paid', 'send_one_off_chase',
          'list_for_review'
        ]
      },
      target_id: { type: 'string', description: 'The id of the specific row this acts on (from a list_* tool). Omit for create_ledger_item/update_chase_agent_config, or when type is list_for_review.' },
      target_kind: { type: 'string', enum: ['receivable', 'payable'], description: 'Required for mark_ledger_item_paid / create_ledger_item.' },
      payload: {
        type: 'object',
        description: "Extra structured data the action needs, e.g. {party, amount, due_date} for create_ledger_item, {cadence_days, tone} for update_chase_agent_config, or {items:[{id, kind, label}]} for list_for_review."
      },
      human_summary: { type: 'string', description: 'One plain-language sentence describing exactly what will happen, shown to the user on the confirm card.' }
    },
    required: ['type', 'human_summary']
  }
};

const TOOLS = [...READ_TOOLS, PROPOSE_ACTION_TOOL];

function isProposeAction(name) {
  return name === 'propose_action';
}

/* ------------------------------------------------------------------ */
/* Read-tool execution — every query is scoped by the verified userId, */
/* never anything the model or the client supplies.                    */
/* ------------------------------------------------------------------ */
async function execReadTool(name, input, userId) {
  try {
    if (name === 'list_pending_import_suggestions') return await toolListPendingSuggestions(userId);
    if (name === 'list_pending_agent_actions') return await toolListPendingAgentActions(userId);
    if (name === 'list_open_ledger_items') return await toolListOpenLedgerItems(input, userId);
    if (name === 'list_chase_targets') return await toolListChaseTargets(input, userId);
    if (name === 'get_chase_agent_config') return await toolGetChaseAgentConfig(userId);
    return { error: `Unknown tool ${name}` };
  } catch (e) {
    console.error(`[marginActions] tool ${name} threw:`, e.message);
    return { error: 'That lookup failed just now.' };
  }
}

async function toolListPendingSuggestions(userId) {
  const rows = await selectRows(
    'import_suggestions',
    `select=id,from_phone,mime_type,proposal,received_at&user_id=eq.${userId}&status=eq.pending&order=received_at.desc&limit=25`
  );
  if (!rows.length) return { suggestions: [], note: 'Nothing pending.' };
  return {
    suggestions: rows.map(r => ({
      id: r.id,
      received_at: r.received_at,
      entries: ((r.proposal && r.proposal.entries) || []).map(e => ({ target: e.target, party: e.party || e.label || null, amount: e.amount }))
    }))
  };
}

async function toolListPendingAgentActions(userId) {
  const rows = await selectRows(
    'agent_actions',
    `select=id,kind,title,rationale,amount,currency,confidence&user_id=eq.${userId}&agent=eq.close_collections&status=eq.proposed&order=confidence.desc.nullslast,created_at.desc&limit=50`
  );
  if (!rows.length) return { actions: [], note: 'Nothing pending in the Agent Queue.' };
  return { actions: rows };
}

async function toolListOpenLedgerItems(input, userId) {
  const kind = (input && input.kind === 'payable') ? 'payable' : 'receivable';
  const table = kind === 'payable' ? 'payables' : 'receivables';
  let query = `select=id,party_name,amount,due_date,source&user_id=eq.${userId}&status=eq.open&order=due_date.asc.nullslast&limit=100`;
  const partyQuery = (input && input.party_query) ? String(input.party_query).trim() : '';
  if (partyQuery) query += `&party_name=ilike.*${encodeURIComponent(partyQuery)}*`;
  const rows = await selectRows(table, query);
  if (!rows.length) return { items: [], note: `No open ${kind}s${partyQuery ? ' matching "' + partyQuery + '"' : ''}.` };
  return { kind, items: rows };
}

async function toolListChaseTargets(input, userId) {
  let query = `select=id,party_name,amount,due_date,invoice_ref,state,contact_phone,receivable_id&user_id=eq.${userId}&order=updated_at.desc&limit=100`;
  if (input && input.state) query += `&state=eq.${encodeURIComponent(input.state)}`;
  const partyQuery = (input && input.party_query) ? String(input.party_query).trim() : '';
  if (partyQuery) query += `&party_name=ilike.*${encodeURIComponent(partyQuery)}*`;
  const rows = await selectRows('whatsapp_chase_targets', query);
  const out = rows.length ? { targets: rows } : { targets: [], note: 'No matching chase targets.' };
  if (partyQuery) out.reminder_check = await reminderCheck(userId, partyQuery);
  return out;
}

/** Can a one-off reminder go to this customer now, and if not, what to say (2026-11-23). */
async function reminderCheck(userId, party) {
  try {
    const prep = await remindCustomer.prepare(userId, party);
    const v = remindCustomer.whatsappVerdict(prep);
    if (!prep.found) return { found: false, can_remind: false, say: v.say };
    const o = prep.out;
    return {
      found: true, party: o.party, owes: o.amount, invoice_ref: o.invoice_ref, due_date: o.due_date,
      has_whatsapp_number: o.has_phone, payment_reminders: o.reminders,
      can_remind: v.can,
      ...(v.can ? { how: 'propose_action send_one_off_chase with payload.party = "' + o.party + '"' } : { missing: v.reason, say: v.say }),
      ...(v.offer ? { offer: 'propose_action ' + v.offer + ' (switch payment reminders back on)' } : {})
    };
  } catch (e) {
    console.error('[marginActions] reminderCheck failed:', e.message);
    return { found: false, can_remind: false, say: 'I couldn\'t check that customer just now. Try again in a minute.' };
  }
}

async function toolGetChaseAgentConfig(userId) {
  const rows = await selectRows(
    'agent_deployments',
    `select=status,config,deployed_at&user_id=eq.${userId}&agent_id=eq.chase_agent&limit=1`
  );
  if (!rows.length) return { deployed: false, note: 'Payment reminders have never been switched on for this business.' };
  return { deployed: true, status: rows[0].status, config: rows[0].config || {} };
}

/* ------------------------------------------------------------------ */
/* Proposal validation — before any confirm card is shown               */
/* ------------------------------------------------------------------ */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TARGET_TABLE = {
  mark_ledger_item_paid: (p) => (p.target_kind === 'payable' ? 'payables' : 'receivables'),
  approve_suggestion: () => 'import_suggestions',
  reject_suggestion: () => 'import_suggestions',
  approve_agent_action: () => 'agent_actions',
  dismiss_agent_action: () => 'agent_actions',
  stop_chasing_party: () => 'whatsapp_chase_targets',
  mark_chase_target_paid: () => 'whatsapp_chase_targets',
  send_one_off_chase: () => 'whatsapp_chase_targets'
};
const NAME_SEARCHABLE = { receivables: 'status=eq.open', payables: 'status=eq.open', whatsapp_chase_targets: null };

/**
 * Make sure a proposal points at one real row this user owns BEFORE a
 * confirm card goes out. The model sometimes puts a name ("meridian") where
 * the row id belongs; the card then looks fine but Confirm can never work
 * (2026-09-23). A name is resolved to its row when exactly one open row
 * matches; otherwise the caller gets a plain message to send instead.
 *
 * @returns {Promise<{ok:true, proposal:object} | {ok:false, message:string}>}
 */
async function validateProposal(p, userId, opts) {
  // A one-off reminder, for a customer from any source, on both doors: WhatsApp sends it on the tap
  // (executeAction below); the web chat's Confirm posts it to remind-now. Same checks, same words.
  if (p && p.type === 'send_one_off_chase') return validateReminder(p, userId, opts);
  const tableFor = TARGET_TABLE[p && p.type];
  if (!tableFor) return { ok: true, proposal: p };           // no row target (create, pause, config, list_for_review)
  const table = tableFor(p);
  const raw = String(p.target_id || '').trim();

  if (UUID_RE.test(raw)) {
    const rows = await selectRows(table, `select=id&id=eq.${raw}&user_id=eq.${userId}&limit=1`).catch(() => []);
    if (rows.length) return { ok: true, proposal: p };
    return { ok: false, message: "I couldn't find that item any more. It may already be done. Ask me to list what's open." };
  }

  const name = raw || String((p.payload && (p.payload.party || p.payload.party_name)) || '').trim();
  if (!name || !(table in NAME_SEARCHABLE)) {
    return { ok: false, message: "I couldn't pin down which item you mean. Ask me to list them first, then tell me which one." };
  }
  const extra = NAME_SEARCHABLE[table] ? '&' + NAME_SEARCHABLE[table] : '';
  const rows = await selectRows(
    table,
    `select=id,party_name,amount&user_id=eq.${userId}${extra}&party_name=ilike.*${encodeURIComponent(name)}*&limit=6`
  ).catch(() => []);
  if (rows.length === 1) return { ok: true, proposal: Object.assign({}, p, { target_id: rows[0].id }) };
  if (!rows.length) {
    const what = table === 'payables' ? 'open payable' : table === 'receivables' ? 'open receivable' : 'chase';
    return { ok: false, message: `I couldn't find an ${what} for "${name}" in your Margyn ledger. It may already be marked paid, or it lives in Zoho, Tally or Odoo, which have to be updated there.` };
  }
  const list = rows.slice(0, 5).map((r, i) => `${i + 1}. ${r.party_name}${r.amount != null ? ' (₹' + Number(r.amount).toLocaleString('en-IN') + ')' : ''}`).join('\n');
  return { ok: false, message: `More than one match for "${name}":\n${list}\nWhich one?` };
}

/** Which customer a send_one_off_chase means: payload.party, a name in target_id, or a Chase row's id. */
async function reminderParty(targetId, payload, userId) {
  const named = String((payload && (payload.party || payload.party_name)) || '').trim();
  if (named) return named;
  const raw = String(targetId || '').trim();
  if (!UUID_RE.test(raw)) return raw;
  const rows = await selectRows('whatsapp_chase_targets', `select=party_name&user_id=eq.${userId}&or=(id.eq.${raw},receivable_id.eq.${raw})&limit=1`).catch(() => []);
  return rows[0] ? rows[0].party_name : '';
}

/**
 * "Chase Centaur" on WhatsApp (2026-11-23). A card goes out only when the reminder can really go:
 * the customer owes something in the books, has a WhatsApp number, isn't switched off, and payment
 * reminders are on. Otherwise the user gets one plain message with what's missing; when reminders
 * are paused, the card offered is the switch instead.
 */
async function validateReminder(p, userId, opts) {
  const web = !!(opts && opts.channel === 'web');
  // WhatsApp shows "Tap Confirm and I will:\n" before the line; the web card shows it on its own.
  const line = (t) => (web ? t.charAt(0).toUpperCase() + t.slice(1) : t);
  const party = await reminderParty(p.target_id, p.payload, userId);
  if (!party) return { ok: false, message: 'Which customer should I remind? Tell me their name.' };
  const prep = await remindCustomer.prepare(userId, party);
  const v = remindCustomer.whatsappVerdict(prep);
  if (v.can) {
    return { ok: true, proposal: { type: 'send_one_off_chase', target_id: prep.item.receivable_id, payload: { party: prep.item.party }, human_summary: line(remindCustomer.confirmSummary(prep)) } };
  }
  if (v.offer === 'resume_chase_agent') {
    return { ok: true, proposal: { type: 'resume_chase_agent', payload: { then_remind: prep.item.party }, human_summary: line(remindCustomer.resumeSummary(prep)) } };
  }
  return { ok: false, message: v.say };
}

/* ------------------------------------------------------------------ */
/* WhatsApp confirm/cancel handshake                                   */
/* ------------------------------------------------------------------ */
/**
 * Persist a proposed action so a later, disconnected webhook event (the
 * button tap) can find it again. Called by whatsappAgent.js right before it
 * sends the confirm/cancel buttons; the row is updated with the outbound
 * message id once the send call returns (see setPendingActionMessageId).
 */
async function createPendingAction({ userId, fromPhone, type, targetId, targetKind, payload, humanSummary }) {
  const rows = await insertRows('whatsapp_pending_actions', [{
    user_id: userId,
    from_phone: fromPhone,
    action_type: type,
    target_id: targetId || null,
    target_kind: targetKind || null,
    payload: payload || {},
    human_summary: humanSummary || ''
  }]);
  return rows[0];
}

async function setPendingActionMessageId(id, waMessageId) {
  if (!waMessageId) return;
  await updateRows('whatsapp_pending_actions', `id=eq.${id}`, { wa_message_id: waMessageId }).catch(() => {});
}

/**
 * Look up a still-pending action by the outbound message it was attached to.
 * Accepts one id or several: a reply can reference either WhatsApp's wamid or
 * Gupshup's gsId, and we stored whichever Gupshup returned on send.
 */
async function findPendingAction(userId, contextIds) {
  const ids = (Array.isArray(contextIds) ? contextIds : [contextIds]).filter(Boolean).map(String);
  if (!ids.length) return null;
  const list = ids.map((i) => '"' + i.replace(/"/g, '') + '"').join(',');
  const rows = await selectRows(
    'whatsapp_pending_actions',
    `select=*&user_id=eq.${userId}&wa_message_id=in.(${encodeURIComponent(list)})&status=eq.pending&order=created_at.desc&limit=1`
  ).catch(() => []);
  return rows[0] || null;
}

/**
 * Fallback when a Confirm/Cancel reply can't be tied to a message id: the
 * user's most recent pending action, if it was proposed in the last
 * `withinMinutes`. Only ever used when the reply itself is an unambiguous
 * "confirm" or "cancel", so a stale proposal can't be executed by accident.
 */
async function findLatestPendingAction(userId, withinMinutes = 30, fromPhone) {
  const since = new Date(Date.now() - withinMinutes * 60000).toISOString();
  // With several people on one account, a bare "Confirm" only resolves a
  // card that was sent to the same person (from_phone is stored as the raw
  // BSP sender, which is what fromPhone is here too).
  const who = fromPhone ? `&from_phone=eq.${encodeURIComponent(fromPhone)}` : '';
  const rows = await selectRows(
    'whatsapp_pending_actions',
    `select=*&user_id=eq.${userId}&status=eq.pending&created_at=gte.${encodeURIComponent(since)}${who}&order=created_at.desc&limit=1`
  ).catch(() => []);
  return rows[0] || null;
}

/** After one pending action resolves, retire any duplicates of it (same type
 *  + target) so a later tap on an older copy can't run it a second time. */
async function expireDuplicatePending(pending) {
  let filter = `user_id=eq.${pending.user_id}&status=eq.pending&action_type=eq.${encodeURIComponent(pending.action_type)}&id=neq.${pending.id}`;
  filter += pending.target_id ? `&target_id=eq.${encodeURIComponent(pending.target_id)}` : '&target_id=is.null';
  await updateRows('whatsapp_pending_actions', filter, { status: 'expired', resolved_at: new Date().toISOString() }).catch(() => {});
}

/**
 * Resolve a pending action once the button reply arrives. `confirmed` is
 * decided by the caller from the button id/text — this function only ever
 * executes a write when confirmed is exactly true, and marks the row
 * cancelled otherwise. Errors during execution are recorded on the row
 * (status: 'failed') rather than thrown, so the webhook can still 200 and
 * reply to the sender with what happened.
 */
async function resolvePendingAction(pending, confirmed, actor) {
  if (!confirmed) {
    await updateRows('whatsapp_pending_actions', `id=eq.${pending.id}`, { status: 'cancelled', resolved_at: new Date().toISOString() });
    await expireDuplicatePending(pending);
    return { ok: true, executed: false };
  }
  try {
    const done = await executeAction({
      type: pending.action_type,
      targetId: pending.target_id,
      targetKind: pending.target_kind,
      payload: pending.payload
    }, pending.user_id, actor);
    await updateRows('whatsapp_pending_actions', `id=eq.${pending.id}`, { status: 'confirmed', resolved_at: new Date().toISOString() });
    await expireDuplicatePending(pending);
    // reply: what to tell the person instead of the generic "Done" (e.g. "Sent ✅ ..." or "Preview only").
    return { ok: true, executed: true, reply: (done && done.reply) || null };
  } catch (e) {
    await updateRows('whatsapp_pending_actions', `id=eq.${pending.id}`, { status: 'failed', error: e.message, resolved_at: new Date().toISOString() }).catch(() => {});
    // userMessage: plain words safe to show on WhatsApp (never the raw error).
    return { ok: false, executed: false, error: e.message, userMessage: e.userMessage || null };
  }
}

/**
 * Server-side execution of a confirmed action, using the service-role key —
 * the WhatsApp channel has no browser to run app.html's runProposedAction,
 * so this is that function's counterpart for this one channel. Every branch
 * mirrors the exact same table/columns/status values runProposedAction
 * uses, so a receivable settled from WhatsApp looks identical to one
 * settled from the app. Scope is intentionally narrower in one place:
 * approve_suggestion here only handles receivable/payable entries (the
 * common case for a forwarded invoice/bill) — an import suggestion that
 * also touches scalar P&L figures (cash/revenue/etc, which live on the
 * `snapshots` row computed by the app's own ledgerAggregates()) still needs
 * the app to finish, and this leaves those entries alone rather than
 * guessing at a snapshot write.
 */
/* An audit row, stamped with who confirmed it and on which channel
   (2026-09-30). Best-effort: before those columns exist, or if the stamp is
   refused, the row is written without it; a failed log never blocks the
   action itself. */
async function logEvent(actor, rows) {
  const who = actor ? { actor_id: actor.id || null, actor_name: actor.name || null, channel: actor.channel || 'whatsapp' } : {};
  try { return await insertRows('ledger_events', rows.map((r) => ({ ...r, ...who }))); }
  catch (e) { return insertRows('ledger_events', rows).catch(() => {}); }
}

/** An error whose message is plain words for the user (shown on WhatsApp instead of "That didn't go through"). */
function userError(message) {
  const e = new Error(message);
  e.userMessage = message;
  return e;
}

async function executeAction(action, userId, actor) {
  const { type, targetId, targetKind, payload } = action;
  // Where it was confirmed, for the notes below (the Claude connector uses this pipeline too, 2026-11-28).
  const via = actor && actor.channel === 'claude' ? 'Claude' : 'WhatsApp';

  if (type === 'approve_suggestion' || type === 'reject_suggestion') {
    const rows = await selectRows('import_suggestions', `select=*&id=eq.${targetId}&user_id=eq.${userId}&limit=1`);
    if (!rows.length) throw new Error('Suggestion not found');
    const sug = rows[0];
    if (type === 'approve_suggestion') {
      const entries = ((sug.proposal && sug.proposal.entries) || []).filter(e => e.target === 'receivable' || e.target === 'payable');
      const recvRows = entries.filter(e => e.target === 'receivable').map(e => ({ user_id: userId, party_name: e.party || e.label || 'Unknown', amount: e.amount, due_date: e.due_date || null, status: 'open', source: 'upload' }));
      const payRows = entries.filter(e => e.target === 'payable').map(e => ({ user_id: userId, party_name: e.party || e.label || 'Unknown', amount: e.amount, due_date: e.due_date || null, status: 'open', source: 'upload' }));
      if (recvRows.length) await insertRows('receivables', recvRows);
      if (payRows.length) await insertRows('payables', payRows);
      if (recvRows.length || payRows.length) {
        await logEvent(actor, [{ user_id: userId, entity_type: recvRows.length ? 'receivable' : 'payable', event: 'imported', source: 'upload', note: (recvRows.length + payRows.length) + ' item(s) imported via ' + via }]);
      }
    }
    await updateRows('import_suggestions', `id=eq.${sug.id}`, { status: type === 'approve_suggestion' ? 'approved' : 'rejected', decided_at: new Date().toISOString() });
    return;
  }

  if (type === 'approve_agent_action' || type === 'dismiss_agent_action') {
    await reviewAgentAction({ actionId: targetId, userId, decision: type === 'approve_agent_action' ? 'approve' : 'reject' });
    return;
  }

  if (type === 'pause_chase_agent' || type === 'resume_chase_agent') {
    const rows = await selectRows('agent_deployments', `select=status,config&user_id=eq.${userId}&agent_id=eq.chase_agent&limit=1`);
    if (!rows.length) {
      // Never deployed: there is nothing to switch, and "Done" would be a lie (2026-11-23).
      throw userError('Payment reminders were never set up for this business, so there was nothing to switch. Set them up in the Margyn app: Automations > Roster > Payment Chase > Deploy.');
    }
    const patch = { status: type === 'pause_chase_agent' ? 'paused' : 'active', updated_at: new Date().toISOString() };
    // Switched off inside the config too: switching on means on.
    if (type === 'resume_chase_agent' && rows[0].config && rows[0].config.enabled === false) patch.config = Object.assign({}, rows[0].config, { enabled: true });
    await updateRows('agent_deployments', `user_id=eq.${userId}&agent_id=eq.chase_agent`, patch);
    if (type === 'resume_chase_agent' && payload && payload.then_remind) {
      return { reply: 'Done ✅ Payment reminders are on again. Ask me to remind ' + payload.then_remind + ' and I\'ll show you the message before it goes.' };
    }
    return;
  }

  if (type === 'update_chase_agent_config') {
    const rows = await selectRows('agent_deployments', `select=config&user_id=eq.${userId}&agent_id=eq.chase_agent&limit=1`);
    const newConfig = Object.assign({}, (rows[0] && rows[0].config) || {}, payload || {});
    await updateRows('agent_deployments', `user_id=eq.${userId}&agent_id=eq.chase_agent`, { config: newConfig, updated_at: new Date().toISOString() });
    return;
  }

  if (type === 'mark_ledger_item_paid') {
    const table = targetKind === 'payable' ? 'payables' : 'receivables';
    const rows = await selectRows(table, `select=*&id=eq.${targetId}&user_id=eq.${userId}&limit=1`);
    if (!rows.length) throw new Error('Ledger item not found');
    const r = rows[0];
    const settledKind = table === 'payables' ? 'paid' : 'received';
    await updateRows(table, `id=eq.${r.id}`, { status: 'settled', settled_at: new Date().toISOString(), settled_amount: r.amount, settled_kind: settledKind });
    await logEvent(actor, [{ user_id: userId, entity_type: table === 'payables' ? 'payable' : 'receivable', entity_id: r.id, event: 'settled', party_name: r.party_name, amount: r.amount, source: r.source || 'manual', note: 'marked ' + settledKind + ' via ' + via }]);
    return;
  }

  if (type === 'create_ledger_item') {
    const p = payload || {};
    const table = targetKind === 'payable' ? 'payables' : 'receivables';
    await insertRows(table, [{ user_id: userId, party_name: p.party || 'Unknown', amount: Number(p.amount) || 0, due_date: p.due_date || null, status: 'open', source: 'manual' }]);
    await logEvent(actor, [{ user_id: userId, entity_type: table === 'payables' ? 'payable' : 'receivable', event: 'created', party_name: p.party, amount: p.amount, source: 'manual', note: 'logged via ' + via }]);
    return;
  }

  if (type === 'stop_chasing_party') {
    await updateRows('whatsapp_chase_targets', `id=eq.${targetId}&user_id=eq.${userId}`, { state: 'stopped', resolution: 'Stopped via ' + via + '.', next_chase_at: null });
    return;
  }

  if (type === 'mark_chase_target_paid') {
    const rows = await selectRows('whatsapp_chase_targets', `select=*&id=eq.${targetId}&user_id=eq.${userId}&limit=1`);
    if (!rows.length) throw new Error('Chase target not found');
    const t = rows[0];
    await updateRows('whatsapp_chase_targets', `id=eq.${t.id}`, { state: 'resolved_paid', resolution: 'Marked paid via ' + via + '.', resolved_at: new Date().toISOString(), next_chase_at: null });
    if (t.receivable_id) {
      await updateRows('receivables', `id=eq.${t.receivable_id}`, { status: 'settled', settled_at: new Date().toISOString(), settled_amount: t.amount, settled_kind: 'received' }).catch(() => {});
    }
    return;
  }

  if (type === 'send_one_off_chase') {
    // One approved chase template through sendGuard, logged as a chase (_lib/remindCustomer.js), for a customer
    // from any source. Everything is checked again at the tap: the number, the switch, a reply since the card.
    // (Before 2026-11-23 this sent free text, which WhatsApp drops outside 24 hours, and still said "Done".)
    const party = await reminderParty(targetId, payload, userId);
    const prep = await remindCustomer.prepare(userId, party);
    const v = remindCustomer.whatsappVerdict(prep);
    if (!v.can) throw userError(v.offer ? v.say + ' Nothing was sent. Ask me again and I\'ll offer to switch them on.' : v.say);
    const r = await remindCustomer.send(userId, prep);
    const reply = remindCustomer.replyAfterSend(prep, r);
    if (!reply) throw userError('WhatsApp didn\'t take the reminder to ' + prep.item.party + ', so nothing was sent. Try again later, or remind them from the app.');
    return { reply };
  }

  throw new Error('Unknown action type: ' + type);
}

module.exports = {
  TOOLS, isProposeAction, execReadTool, validateProposal,
  createPendingAction, setPendingActionMessageId, findPendingAction, findLatestPendingAction, resolvePendingAction, executeAction
};
