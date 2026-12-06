# Plan: Margyn understands anything you say (6 Dec 2026)

## The goal

Anyone who writes to Margyn on WhatsApp, chat or voice should be able to say what they want in their own words: any phrasing, Hindi or English, short or long. Margyn should understand it, do it if it's allowed to, ask when it's truly unsure, and say honestly when it can't do something yet.

## What's wrong today

**1. On WhatsApp, word filters decide before the AI sees the message.** These are hand-written word lists in the code:

| Word filter | Where | What it decides | What goes wrong |
|---|---|---|---|
| `updatesIntent` | api/_lib/whatsappAgent.js:507 | "Stop / start my updates" | Only the phrasings on the list work (the Yash problem, 5 Dec) |
| `isTapOrAck` / `asksSomething` / `TOPIC_WORDS` | whatsappAgent.js:545–563 | "Is this a yes to the saved update, or a real question?" | A short real question can get last night's update instead of an answer |
| `isHardFinancialCommand` | whatsappAgent.js:94–105 | Blocks "pay X" messages | It's fine as a safety rule, but it works by matching words, so it can block innocent messages |
| `actionDecision` / `buttonLabelDecision` | api/whatsapp.js:501–515 | Confirm / Cancel | "Haan kar do" or "go ahead" don't count as Confirm |
| `isOnboardText` | api/_lib/onboardText.js:15 | "Set me up" | Only 6 exact phrases work |
| `classifyReplyIntent` | api/_lib/chaseEngine.js:255 | What a customer meant when replying to a payment reminder | **Live bug:** "haven't paid yet, will pay tomorrow" matches the word "paid", so it's recorded as *paid* and the chase stops |

For Chase replies, the AI only gets a look when the word filter finds nothing, and only if `CHASE_AGENT_CLASSIFIER=on` is set in Vercel.

**2. On WhatsApp, Margyn can only do what it has an action for.** It has about 27 actions: reading the books, 9 WhatsApp-specific ones, and 8 kinds of change it can propose (mostly Chase). There's nothing for update timing, which updates you get, quiet hours, adding people, reply language, alert size limits, snoozing a finding, and so on. Even when it understands, it can't act.

**3. Every channel has its own list.** In-app chat and voice have 35 actions (`api/ask-margyn.js`), WhatsApp has 27, and the Claude connector has its own list (`api/_lib/mcpTools.js`). Something added in one place doesn't appear in the others.

In-app chat and voice already work the right way: the AI reads first and picks an action. WhatsApp and Chase replies are the ones that need fixing.

## The design: the AI and the rules work together

The word filters stay, but they stop being the judge. They become a second opinion.

```
message ──► 1. Button taps (exact button ids only, instant)
        │
        ├─► 2a. Reader (AI, cheap model) ─┐
        │                                 ├─► 3. Tandem decision ─► 4. Act / Ask / Answer
        └─► 2b. Rules (today's filters) ──┘
```

**1. Button taps.** When someone presses a WhatsApp button, we get an exact id, so no understanding is needed. This stays as it is.

**2a. The Reader.** One fast, cheap AI call (Haiku) for every typed message. It's given:
- the message,
- the last 3 messages,
- what's waiting right now: a Confirm card, a saved update, an open chase, an onboarding step,
- who's writing and what they're allowed to do.

It returns a short structured note:
- **what they want**, picked from a fixed list of about 30 wishes (`stop_updates`, `change_update_time`, `confirm_pending`, `question_about_books`, `paid_claim`, `promise_to_pay`, `cant_do_yet`, …),
- **the details**: which customer, amount, date, which update, time,
- **how sure** it is (0–1),
- **language**,
- **anything ambiguous**.

**2b. Rules.** Today's word filters run at the same time and give their own answer. They become hints.

**3. Tandem decision.** This is the important part:

| Reader | Rules | What happens |
|---|---|---|
| Sure (≥0.8) | Agree | Act right away |
| Sure | Say nothing (new phrasing) | Trust the Reader and act. Log it as "rules missed this" |
| Sure | Disagree | If the action is easy to undo (stop updates, snooze), act and say how to undo it. If it's hard to undo (mark paid, stop a chase, change books), ask one short question |
| Unsure (<0.8) | Say something | Ask one short question that offers the rules' reading ("Do you want me to pause your daily updates?") |
| Unsure | Say nothing | Pass it to the main Margyn conversation, which answers or asks |
| Down or timed out | Anything | Fall back to the rules alone, which is today's behaviour. The Reader failing never makes Margyn worse than today |

Two safety rules that the AI can never override:
- **Stop wins.** If either side thinks someone wants to stop messages, stop them. Opt-outs must always be honoured, and a stop can be undone with one word.
- **Money never moves.** There's no action that pays, transfers or refunds, so no wording can make it happen. The "pay X" word filter stays as an extra lock.

Every case where the Reader and the rules disagree is saved. That record is how both get better over time.

**4. Act / Ask / Answer.** Clear simple wishes (stop/start updates, Confirm/Cancel, "show the full update") are handled directly. Everything else goes to the main Margyn conversation with the Reader's note attached, so it starts out already knowing what the person meant.

## The fix, in 5 steps

### Step 1: Reader + tandem on WhatsApp (owner and team messages)
- New `api/_lib/reader.js`: the Reader call, the list of wishes, and the tandem table above.
- The `runConversation` flow becomes: button taps, then Reader and rules together, then the decision.
- Confirm/Cancel in any words: "haan kar do", "go ahead", "nahi rehne do".
- "Show me the update" vs a real question is decided by the Reader, with what's waiting given as context.
- **Shadow first:** for 3 days the Reader only runs and logs, and today's rules still decide. Then we compare the two on real messages and switch over.
- New table `reader_log` (message, Reader answer, rules answer, final decision, outcome).

### Step 2: The same for customers replying to payment reminders
- **Fix the "haven't paid" bug now.** Negative phrasings ("not paid", "haven't paid", "abhi nahi diya") can never count as paid.
- The Reader runs on every Chase reply, with the rules as the second opinion. On paid/stop/dispute decisions the Reader decides and the rules cross-check.
- When the two disagree about "paid", it goes to "needs a look" rather than stopping the chase.
- `CHASE_AGENT_CLASSIFIER` is no longer needed; this becomes the normal behaviour.

### Step 3: One action list for every channel
- One shared list (`api/_lib/actions/`). Each action says what it does in plain words, who may use it, how risky it is (read / change a setting / change the books / never), and whether it needs a Confirm.
- WhatsApp, chat, voice and the Claude connector all draw from it.
- Missing actions get added: update times, which updates, quiet hours, a team member's updates, adding/removing a person, reply language, alert size limit, snooze/mark-fixed a finding, send to accountant, set OD limit, "remind me about X on Friday", stop/restart chasing one customer, and a connect-your-books link.

### Step 4: Standing wishes + "can't do yet"
- **Standing wishes:** "reply in Hindi", "don't mention GST", "only ping me above ₹1 lakh", "no messages on Sunday". They're saved per person in plain words with a structured version, used in every reply, and respected by Watch when it sends updates. You can see and remove them in the app under People.
- **Can't do yet:** when someone asks for something Margyn has no action for, it says so honestly, offers the nearest thing it can do, and logs the request. A new "Asked for, can't do yet" list in the Ops Console shows each week what to build next.

### Step 5: Test bank from real messages
- Every real message so far (Mihir, Yash, team, customer replies), labelled once with what it really meant.
- It's replayed every night through the Reader and rules, giving a score: correct / asked a question / wrong. Each "wrong" is listed.
- Nothing ships if the score goes down. The bar is real messages, not made-up ones.

## Shipping

| PR | What's in it | Your steps |
|---|---|---|
| A | Steps 1 + 2 (Reader, tandem, Chase bug fix), shadow mode on | Run 1 SQL (the `reader_log` table) and merge. After 3 days, review the comparison, then switch on |
| B | Step 3 (one action list + new actions) | Merge only |
| C | Steps 4 + 5 (standing wishes, can't-do list, test bank) | Run 1 SQL (standing wishes table) and merge |

Each one gets an entry in "What's new" in the app.

## Cost

One Haiku call of about 700 words in and 100 out for each typed message. That's a small fraction of a rupee per message, far less than the main reply already costs. Button taps cost nothing. The main reply keeps using the same models as today.

## What doesn't change

- Mihir's Tally numbers and every calculation.
- No new way to move money.
- Anything that changes the books still needs Confirm.
- If the Reader is down, Margyn behaves exactly as it does today.
