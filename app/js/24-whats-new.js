/* ============================================================
   WHAT'S NEW — a card that floats over the app after each release and
   says what shipped and exactly how to use it.

   EVERY RELEASE THAT CHANGES SOMETHING A USER CAN SEE ADDS AN ENTRY AT THE
   TOP OF MG_RELEASES (newest first). The id must be new; that is what makes
   the card appear once for everyone. Write for the business owner, not for
   us: what it does for them, then how to use it (the exact words to say,
   the key to press, the page to open).

   Seen-state is saved on the account (profiles.preferences.whats_new_seen)
   so it doesn't come back on another device, with a localStorage copy for
   accounts without the preferences column. A first-time account sees only
   the newest release; after that, everything released since their last
   visit (up to three). Reopen any time from the search palette: "What's new".
   ============================================================ */
const MG_RELEASES = [
  {
    id:'2026-12-23-usual-pay', date:'23 Dec 2026', title:'“Late” now follows how each customer really pays',
    items:[
      { t:'Late means later than usual, customer by customer', what:'Many bills in Tally have no credit period, and Margyn used to count them as late from the day they were made. Now each one is late only after the time that customer usually takes to pay you, worked out from their last six months and updated as they pay. Your late total will look lower: the rest is money still arriving at its normal time.',
        how:'Open <b>Receivables</b> and click a customer to see their usual time. If you set a credit period in Tally, Margyn uses that instead. Nothing to do if you use Zoho Books or Odoo.' },
      { t:'See who has started paying slower', what:'Margyn compares each customer’s last 60 days with the four months before.',
        how:'Ask <b>“who is taking longer to pay me?”</b>' },
      { t:'Balances right even while Tally is being updated', what:'An entry made in Tally just as Margyn was reading it could leave that customer, supplier or bank balance off until the next update. Margyn now matches each balance to the entries, account by account, and waits to show a total it can’t match.',
        how:'Nothing to do.' }
    ]
  },
  {
    id:'2026-12-23-number-truth', date:'23 Dec 2026', title:'Your numbers, rechecked entry by entry',
    items:[
      { t:'GST, money in and out, and what you owe', what:'We rebuilt every figure from the entries in your books and corrected the ones that were off. The GST estimate no longer gets cancelled out by month-end adjustment entries. Money in and out counts what really moved through your bank, cash and overdraft. What you owe suppliers is the same on every page.',
        how:'Nothing to do. If a figure looks different from last week, ask Margyn <b>“how is this worked out?”</b>' },
      { t:'Kits now show their cost', what:'If you put kits together with manufacturing entries in Tally, their margin is now worked out from the cost of the parts.',
        how:'Ask <b>“which kits make the most money?”</b> or open <b>Margin</b>.' },
      { t:'Pulse Score counts money taken at the counter', what:'If customers mostly pay you on the spot, a usual month of takings now counts as money coming in when we score your bills due. Readings also wait until the full list of who owes what has loaded.',
        how:'Open <b>Pulse Score</b> → <b>Show the math</b>.' },
      { t:'WhatsApp updates you can rely on', what:'A payment entered late is no longer mistaken for a credit note, a customer is only called sorted when they have really paid, and GST stops showing as due once it is paid.',
        how:'Your updates come at the same times as before.' },
      { t:'Every figure is checked against your books after each sync', what:'Margyn now compares its own figures with your books each time they sync. If one doesn’t agree yet, Margyn says it is still being matched instead of giving it to you as final, and leaves it out of your WhatsApp updates until it does.',
        how:'Nothing to do. You only see a note when a figure is still being matched.' }
    ]
  },
  {
    id:'2026-12-22-margyn-says-hello', date:'22 Dec 2026', title:'Margyn messages you first',
    items:[
      { t:'Your first WhatsApp comes from Margyn', what:'Once your books are connected and your number is saved, Margyn sends you a first message with where your business stands, so you don’t have to find and save its number.',
        how:'New to Margyn? Tell it <b>“link my WhatsApp number”</b> in the app and give your number, or add it under <b>Settings → People</b>. If you already get messages from Margyn, nothing changes.' }
    ]
  },
  {
    id:'2026-12-21-tally-agent-0210', date:'21 Dec 2026', title:'Tally setup that finishes in one go',
    items:[
      { t:'The Tally agent stays open while you pair', what:'The Margyn Tally Agent window now stays on screen, with a taskbar button, until it is connected, so you can switch to Margyn or WhatsApp to get your code without it disappearing. Setup also closes any old copy that got stuck, instead of saying it cannot be closed.',
        how:'Only when you connect a <b>new</b> PC: in the Tally card click <b>Pair another PC</b>, then <b>Download for Windows</b>. PCs that are already connected need nothing and keep syncing as they are; please do not reinstall on them.' }
    ]
  },
  {
    id:'2026-12-07-claude-from-settings', date:'7 Dec 2026', title:'Connect Margyn to Claude from Settings',
    items:[
      { t:'Margyn in Claude, one click away', what:'Settings now has a Use Margyn in Claude section with the address to paste into Claude and a link to see or remove your Claude connections. Changes made through Claude show as “in Claude” in the audit trail, and Claude can now change your WhatsApp updates and remember your preferences too.',
        how:'Open <b>Settings → Use Margyn in Claude</b>, click <b>Copy</b>, then in Claude open <b>Settings → Connectors → Add custom connector</b>, paste it, click Connect and Allow.' }
    ]
  },
  {
    id:'2026-12-06-say-it-your-way', date:'6 Dec 2026', title:'Tell Margyn what you want, in your own words',
    items:[
      { t:'No keywords, ever', what:'Margyn now reads every WhatsApp message for what you mean, in English, Hindi or Hinglish, typos and all. “Bas karo”, “not today please” or “too many messages” pause your updates. If Margyn isn’t sure, it asks you one short question instead of guessing.',
        how:'Just text Margyn on WhatsApp the way you’d text a person.' },
      { t:'Choose which updates you get', what:'Keep only the morning update, drop the short ones during the day, or have no updates on Sundays. Change it by asking Margyn, or with the new switches under WhatsApp updates.',
        how:'On WhatsApp, say <b>“only mornings please”</b> or <b>“nothing on Sundays”</b>. In the app, open <b>Conversations</b> and use <b>Which updates</b> and <b>No updates on</b>.' },
      { t:'Margyn remembers how you like things', what:'Tell Margyn once, for example “reply in Hindi”, “keep it short” or “don’t mention GST”, and it follows that on WhatsApp, in chat and on voice calls. You can see and remove these under WhatsApp updates in Conversations.',
        how:'Say <b>“from now on, reply in Hindi”</b> to Margyn anywhere. Ask <b>“what have you remembered?”</b> to see the list.' },
      { t:'Say yes or no to a change in words', what:'When Margyn offers a change on a Confirm card, you can reply “haan kar do” or “leave it” instead of tapping. Nothing changes unless it’s clear you said yes.',
        how:'Reply to the card in your own words, or tap Confirm / Cancel as before.' },
      { t:'Customer replies read properly', what:'When a customer replies to a payment reminder with “not paid yet” or “will pay Friday”, Margyn no longer treats it as paid. Reminders stop only when the customer clearly says they’ve paid.',
        how:'Nothing to do. You’ll see the right status under Reminders.' }
    ]
  },
  {
    id:'2026-11-28-margyn-in-claude', date:'28 Nov 2026', title:'Use Margyn inside Claude',
    items:[
      { t:'Add Margyn to Claude', what:'If you use Claude (claude.ai or the Claude app), you can now add Margyn as a connector. Ask Claude anything about your sales, cash, dues, margins, forecast or Pulse Score; have it make a board pack in PowerPoint, an MIS in Excel or an investor update from your own books; and have it remind customers or approve imports. Claude always shows you exactly what it will do and waits for your yes. Team members get only what their role allows. Remove the connection any time on the same page.',
        how:'In Claude, open <b>Settings → Connectors → Add custom connector</b>, paste <b>https://www.margynlabs.com/mcp</b>, click Connect, sign in to Margyn and click <b>Allow</b>.' }
    ]
  },
  {
    id:'2026-11-24-short-questions-answered', date:'24 Nov 2026', title:'Short questions get a straight answer on WhatsApp',
    items:[
      { t:'Reply with a few words, get the answer', what:'On Zoho Books and Odoo businesses, a short reply to Margyn’s update on WhatsApp, like “collections this month” or “late customers”, now gets its own fresh answer from your books, instead of the full update first. Tapping See details or replying “yes” still brings the full update.',
        how:'Reply to any Margyn update on WhatsApp with what you want to know, in a few words.' }
    ]
  },
  {
    id:'2026-11-23-remind-any-customer', date:'23 Nov 2026', title:'Remind any customer, from WhatsApp or chat',
    items:[
      { t:'Ask Margyn to remind a customer', what:'Text Margyn on WhatsApp, or ask in the Margyn panel, “remind Centaur”. You see the exact WhatsApp message and the number it goes to, and it is sent only when you tap Confirm. This works for customers in Tally, Zoho Books and Odoo too, not just the ones you typed into Margyn. If their number is missing, or payment reminders are off for your business, Margyn tells you what’s missing and how to fix it in one step.',
        how:'Say or type <b>remind</b> and the customer’s name, check the message, then tap <b>Confirm</b>.' }
    ]
  },
  {
    id:'2026-11-23-team-daily-update', date:'23 Nov 2026', title:'Your team can get the daily update too',
    items:[
      { t:'Morning update for anyone on your team', what:'Anyone you have added under People can now get the same morning update you get on WhatsApp, with their name on it. They can text STOP ALERTS to stop it, or START ALERTS to get it again.',
        how:'Open <b>People</b> and switch on <b>Morning update</b> next to their name.' }
    ]
  },
  {
    id:'2026-11-21-my-whatsapp-number', date:'21 Nov 2026', title:'Team members can link their own WhatsApp',
    items:[
      { t:'Link your own WhatsApp number', what:'If you were invited to a business, you can now link your own WhatsApp number to it yourself, without asking the owner. Margyn messages you there straight away with that business’s latest figures, so there’s no number to save: just reply. What you can do there follows your role. The owner sees your number under App logins. Until you link one, Margyn asks once each time you sign in, for a business whose books are connected.',
        how:'Choose your initials at the top right, then <b>My WhatsApp number</b>.' }
    ]
  },
  {
    id:'2026-11-02-first-read-faster', date:'2 Nov 2026', title:'Your Zoho figures arrive in about a minute',
    items:[
      { t:'First figures in about a minute', what:'After you connect Zoho Books, your sales, cash and who owes what now appear as soon as those are read, usually within a minute or two. Item details keep coming in afterwards. While it reads, Home says what it is reading.',
        how:'Connect Zoho Books under <b>Organisations and sources</b>.', act:'connectors' }
    ]
  },
  {
    id:'2026-11-01-remove-means-removed', date:'1 Nov 2026', title:'Removing your data removes all of it',
    items:[
      { t:'Disconnect and remove means a clean slate', what:'When you disconnect Zoho Books or Odoo and choose to remove the data, Margyn now also removes the Pulse readings and forecasts it worked out from those books. If you kept the data and change your mind, Organisations and sources has a Remove kept data button.',
        how:'Open <b>Organisations and sources</b>.', act:'connectors' },
      { t:'Home is honest when your books aren’t connected', what:'With no books connected, Home says its figures are your last reading and when it was taken, instead of a live-sounding forecast.',
        how:'Open <b>Home</b>.', act:'home' }
    ]
  },
  {
    id:'2026-11-01-connect-no-wait', date:'1 Nov 2026', title:'Connecting Zoho Books never leaves you waiting',
    items:[
      { t:'Connecting Zoho Books never leaves you waiting', what:'After you pick your Zoho organisation, Margyn opens Home as soon as your books are in. On a big book it lets you in after a few seconds and fills your figures in by itself when the first read is done. You never need to refresh.',
        how:'Connect Zoho Books under <b>Organisations and sources</b>.', act:'connectors' }
    ]
  },
  {
    id:'2026-11-01-last-checks', date:'1 Nov 2026', title:'Clearer figures on Zoho Books',
    items:[
      { t:'Invoicing shows what saved customers owe', what:'A customer or supplier you’ve saved now shows what they owe in Zoho Books, marked as coming from Zoho Books. Before, a customer owing lakhs read “₹0 settled”.',
        how:'Open <b>Invoicing → Parties</b>.', act:'invoicing' },
      { t:'The forecast says how far off it has been', what:'The Cash forecast now says how far off it has been on your past weeks (“off by about 63% a week”), and what customers actually paid against what it expected, with how far it moved the forecast for that.',
        how:'Open <b>Cash → Forecast</b> → How Margyn built this.', act:'cash' },
      { t:'Smaller fixes', what:'A customer’s Sources tab now says each date is the due date. Days to collect counts days the same way as Margin. While item lines are still coming in, the Items table says that is why it is short of your profit and loss. Tables in Margyn’s answers fit the panel. Settings shows when the owner was last signed in.',
        how:'Open a customer → <b>Sources</b>, or <b>Margin → Items</b>.', act:'margin' }
    ]
  },
  {
    id:'2026-11-01-every-page-agrees', date:'1 Nov 2026', title:'Every page tells the same story',
    items:[
      { t:'Week by week this year, right on Zoho Books', what:'The Cash page’s week-by-week view now starts from what customers really owe you today (your open invoices) and what you owe suppliers (your open bills). Before, on Zoho Books it showed ₹0 owed and a line that dipped below zero.',
        how:'Open <b>Cash → Forecast</b> and scroll to <b>Week by week this year</b>.', act:'cash' },
      { t:'Ledger shows the same margin and runway as Home', what:'Ledger → Position now shows the net margin and working-capital runway from your Pulse Score, the same as Home and Pulse, and calls its invoice list what it is: your largest overdue invoices.',
        how:'Open <b>Ledger → Position</b>.', act:'books' },
      { t:'Tables in Margyn’s answers', what:'When Margyn answers with a table (your top customers, say), it now shows as a proper table instead of lines of | and -.',
        how:'Ask Margyn “Who are my top 5 customers and what do they owe?”', act:'talk' },
      { t:'Sharper answers', what:'Margyn now ranks every item that has a cost when you ask about margin by item, says how many customers are late, lists a supplier’s open bills one by one, and quotes one runway figure.',
        how:'Ask “Which items make the best margin?” or “Show me Beta Supplies’ open bills”.', act:'talk' },
      { t:'Tidier details', what:'Cash conversion cycle on Pulse is now days to get paid minus days you take to pay, the two figures shown above it. Home no longer says it checked a Shopify connection you don’t have, and the Ledger source menu lists only the books you’ve connected.',
        how:'Open <b>Pulse Score</b> → Working capital.', act:'scores' }
    ]
  },
  {
    id:'2026-11-01-margyn-starts-helping', date:'1 Nov 2026', title:'Margyn starts helping the moment you sign in',
    items:[
      { t:'Your first ten minutes, guided', what:'Connect Zoho Books and Margyn says what it’s reading as it goes (“Reading your invoices… 1,000 so far”), then gives you a first read: cash, who owes you most, what’s late and bills due this week. Then three quick questions, each one skippable: the least cash you never want to go below, WhatsApp numbers for your biggest debtors, and who gets the morning update.',
        how:'On a new account, open the Margyn panel and press <b>Zoho Books</b>.', act:'connectors' },
      { t:'What changed since you were last here', what:'Each time you come back, Margyn starts with what moved in your books since your last visit: money that came in and from whom, invoices that went overdue, and bills due this week.',
        how:'Open Margyn after a day away. Ask <b>What did I miss?</b> any time.', act:'talk' },
      { t:'One tap to act on it', what:'Remind a late customer (Margyn shows the exact WhatsApp message first and sends only when you press Send), send this week’s payables to your accountant (WhatsApp opens with the list; you press send), or see the list.',
        how:'Press <b>Remind …</b> or <b>Send this week’s payables to my accountant</b> under Margyn’s opening message.', act:'talk' },
      { t:'Pulse holds steady at the start of a month', what:'On Zoho Books, Net margin now comes from your last finished month, as it already did on Tally. Before, on the 1st it read the new month with no sales yet and the score dropped for no reason.',
        how:'Open <b>Pulse Score</b>: Net margin shows last month’s figure.', act:'scores' },
      { t:'Your first figures wait for the whole first read', what:'Right after you connect Zoho Books, Margyn now waits until every invoice, bill and journal is in before it works out Margin or takes your first Pulse reading. Before, a reading taken halfway could show no sales for a few minutes and make the score jump on day one.',
        how:'Connect Zoho Books: your first Pulse appears once Margyn says the read is done.', act:'scores' },
      { t:'Margin keeps up as item lines arrive', what:'On a newly connected Zoho Books, item lines come in through the day. Margin now refreshes as they land instead of waiting for the night’s sync, and “this month against last” means the whole month before, the same on Margin and when you ask Margyn.',
        how:'Open <b>Margin → Items</b>, or ask Margyn “how were sales in October?”', act:'margin' }
    ]
  },
  {
    id:'2026-11-01-zoho-answers', date:'1 Nov 2026', title:'Clearer answers on Zoho Books',
    items:[
      { t:'Cash forecast on WhatsApp too', what:'Text Margyn “What will our cash be in 4 weeks?” and it answers from the same 13-week forecast as your Cash page, with its range and how close it has been before.',
        how:'Send Margyn that question on WhatsApp, or ask it here.', act:'talk' },
      { t:'“Invoice” for what customers owe', what:'On Zoho Books and Odoo, Margyn says invoice for what customers owe you and bill only for what you owe suppliers, in chat, WhatsApp and your daily updates.',
        how:'Ask Margyn <b>What should I do today?</b>', act:'talk' },
      { t:'Whole balance first, then the late part', what:'When Margyn tells you to call a customer, it says what they owe in all and how much of it is more than a month late, so the two numbers never get mixed up.',
        how:'Ask Margyn <b>What should I do today?</b>', act:'talk' }
    ]
  },
  {
    id:'2026-11-01-zoho-parity', date:'1 Nov 2026', title:'Zoho Books now works like Tally all day',
    items:[
      { t:'Fresh figures in every update', what:'Before each WhatsApp update (10:30, 12:30, 3 pm, 5 pm and the morning and evening ones) Margyn quickly reads your latest invoices, payments and bank balances from Zoho Books or Odoo, so the update is about today, not last night.',
        how:'Nothing to do. Open <b>Conversations</b> to see each update Margyn sent.', act:'history' },
      { t:'Which invoice a payment cleared', what:'Margyn now knows which invoice each Zoho Books payment paid off, and any TDS the customer held back.',
        how:'Ask Margyn <b>What did Bluecrate’s last payment clear?</b>', act:'talk' },
      { t:'Cash on Home right after Sync now', what:'Press Sync now on Zoho Books or Odoo and Home, the forecast and Margyn’s answers show the balance just read, not last night’s.',
        how:'Open <b>Organisations and sources</b>, press <b>Sync now</b>, then go to Home.', act:'connectors' },
      { t:'Tidier, safer connections', what:'Margyn clears out old copies left by earlier reconnects, reconnects cleanly if Zoho stops its access, slows down if Zoho asks it to, and when you disconnect it asks whether to keep or remove the data it copied.',
        how:'Open <b>Organisations and sources</b>.', act:'connectors' }
    ]
  },
  {
    id:'2026-10-31-zoho-tds', date:'31 Oct 2026', title:'Ask about TDS, paid invoices and bills due this week',
    items:[
      { t:'TDS from Zoho Books', what:'Margyn now reads your TDS accounts in Zoho Books: what customers deducted when they paid you (claim it in your return) and what you held back from suppliers (deposit it by the 7th).',
        how:'Ask Margyn <b>How much TDS do we have?</b>', act:'talk' },
      { t:'Is this invoice paid?', what:'Ask about any Zoho Books invoice or bill and Margyn says what is still owed on it, even when the customer paid less because they deducted TDS.',
        how:'Ask <b>Did Bluecrate pay INV-00762?</b> or <b>Which bills are due this week?</b>', act:'talk' },
      { t:'GST when it isn’t set up', what:'If no GST is booked in Zoho Books, Margyn says so instead of showing GST payable as ₹0.',
        how:'Ask <b>What is our GST payable?</b>', act:'talk' }
    ]
  },
  {
    id:'2026-10-31-on-time', date:'31 Oct 2026', title:'Your 10:30 update now always comes',
    items:[
      { t:'10:30 update on every account', what:'The 10:30 WhatsApp update could be skipped on accounts whose books are in Zoho Books or Odoo. It now goes out on every account, and if an update is ever skipped, Conversations › Today’s updates says why.',
        how:'Nothing to do. Look in <b>Conversations</b> › <b>Today’s updates</b> to see each update and when it went.', act:'history' },
      { t:'Home shows payment reminders correctly', what:'Home could say payment reminders were Off while they were on. It now shows the real setting.',
        how:'On <b>Home</b>, see <b>How I work</b> › <b>Payment reminders on WhatsApp</b>.', act:'home' }
    ]
  },
  {
    id:'2026-11-01-onboard', date:'1 Nov 2026', title:'Text “onboard” and Margyn sets you up',
    items:[
      { t:'Text “onboard” on WhatsApp', what:'Send “onboard” to Margyn’s WhatsApp number. Margyn replies with where your setup stands (books connected, how many item details are read and when the rest will be in, whether payment reminders are on) and the one link for the next step. Open a link and Margyn starts that connection on the page itself.',
        how:'On WhatsApp, text <b>onboard</b> to Margyn. Tap the link it sends; for Zoho Books your only step is <b>Accept</b> on Zoho’s own page.', act:'connectors' }
    ]
  },
  {
    id:'2026-11-01-item-report', date:'1 Nov 2026', title:'Sales and purchases by item, month by month',
    items:[
      { t:'Sales and purchases by item', what:'A new table on Margin: each item’s quantity and value sold and bought, for the whole year or one month, with average price and cost. Returns come off sales and vendor credits off purchases, so on Zoho Books it matches Zoho’s own Sales by Item and Purchases by Item reports.',
        how:'Open <b>Margin</b> → <b>Sales and purchases by item</b>, pick a month, and press <b>Download</b> for a spreadsheet. Or ask Margyn “What did I buy by item last month?”', act:'margin' },
      { t:'Zoho Books items arrive faster after you connect', what:'Margyn now reads up to 8 Zoho documents at a time on paid plans (4 on Free) and saves them in batches, so item figures fill in about three times faster, still inside Zoho’s limits. Vendor credits are now read too, and bills with expense lines no longer wait.',
        how:'Nothing to do: connect Zoho Books and it fills by itself. <b>Organisations and sources</b> → <b>Zoho Books</b> shows how far it has got.', act:'connectors' }
    ]
  },
  {
    id:'2026-11-01-zoho-items-fast', date:'1 Nov 2026', title:'Zoho Books item figures in minutes, on any plan',
    items:[
      { t:'Drop Zoho’s own export into Import', what:'Export Invoices, Bills, Credit Notes and Vendor Credits from Zoho Books and drop each file into Import. Margyn spots Zoho’s export, skips the AI reading and adds every item line to the documents it already has from Zoho, so a whole year of item sales, costs and margins is in within minutes, on any Zoho plan. Nothing is written to Zoho, and later edits in Zoho still come in on their own.',
        how:'In Zoho Books: <b>Sales → Invoices → ⋯ → Export</b> (CSV, all invoices); the same for Bills, Credit Notes and Vendor Credits. In Margyn: <b>Import</b> → drop the file → <b>Add item lines from this export</b>.', act:'calculate' },
      { t:'Paid Zoho plans fill on the first night', what:'On Standard, Professional and Premium, Margyn now uses your whole daily Zoho allowance (keeping a margin for the nightly sync) straight after you connect and again overnight, instead of one short run a night. The Zoho Books card says when it will be done: “in about 20 minutes”, “by tomorrow morning” or “in about 3 days”.',
        how:'<b>Organisations and sources</b> → <b>Zoho Books</b>. If it says days, use the export above, or ask Zoho for a short limit raise with the ready-made email on the card.', act:'connectors' },
      { t:'Updates read “Your Zoho Books”', what:'Margyn’s WhatsApp updates on a Zoho account now open “Your Zoho Books as of …”, not “Zoho Books books”.', how:'Nothing to do.', act:'connectors' }
    ]
  },
  {
    id:'2026-10-31-zoho-wording', date:'31 Oct 2026', title:'Zoho Books accounts read as Zoho Books everywhere',
    items:[
      { t:'Your books system, named right', what:'On a Zoho Books account the CFO pack’s profit and loss note, the “What I’m working on” list on Home and the Ledger no longer mention Tally. The CFO pack’s GST section says when no GSTR-2B has come from Zoho yet, instead of asking you to connect Zoho.',
        how:'Open <b>CFO pack</b> or <b>Ledger</b>.', act:'cfopack' },
      { t:'Customers and suppliers counted the way Zoho keeps them', what:'“Is all your data in?” now counts Zoho’s own customers and suppliers. It checks that every one with a phone, email or GSTIN is saved in Margyn, and says the rest show from their invoices and bills, so it no longer warns about contacts that have nothing to save.',
        how:'<b>Organisations and sources</b> → <b>Is all your data in?</b>', act:'connectors' }
    ]
  },
  {
    id:'2026-10-31-zoho-data-check', date:'31 Oct 2026', title:'“Is all your data in?” for every part of Zoho Books',
    items:[
      { t:'The data check covers all of Zoho Books', what:'For Zoho Books the check now lists every part Margyn reads: invoices and bills against Zoho’s own counts, payments, account postings, bank accounts, customers and suppliers (and how many have a phone number for reminders), items, item lines and returns. It also says plainly what Margyn doesn’t read from Zoho and why that doesn’t change your figures.',
        how:'<b>Organisations and sources</b> → <b>Is all your data in?</b>', act:'connectors' },
      { t:'Item lines fill in faster', what:'Margyn now reads three Zoho documents at a time, still inside Zoho’s limits and your daily allowance, so item history fills in sooner.',
        how:'<b>Organisations and sources</b> → <b>Zoho Books</b> → <b>Fill now</b>.', act:'connectors' }
    ]
  },
  {
    id:'2026-10-30-zoho-items', date:'30 Oct 2026', title:'Products and item margins from Zoho Books',
    items:[
      { t:'Item-level figures for Zoho Books', what:'Margyn now reads the items on each Zoho Books invoice, bill, credit note and vendor credit, so everything it does with Tally items works for Zoho too: what sold, price, cost and margin per product, items sold below cost, a customer’s and a supplier’s top items, and finding entries by item. Returns are taken off.',
        how:'Ask Margyn “Which products am I selling below cost?” or “How is the gauze swab doing?”, or open <b>Margin</b> for the item table.', act:'margin' },
      { t:'Item lines fill in newest first', what:'Zoho Books gives each document’s items only one at a time, inside a daily allowance, so the history fills in over a few nights, this month and year first. Until then Margyn says which dates are complete. An item never bought on a bill is costed at the purchase rate on your Zoho item list, and says so.',
        how:'<b>Organisations and sources</b> → <b>Zoho Books</b> shows how many documents are read. Press <b>Fill now</b> once: it keeps reading until everything is in or today’s allowance is used up. Items that are only ever sold (a service, a catch-all line) are marked “sales-only item”.', act:'connectors' }
    ]
  },
  {
    id:'2026-10-30-chase-zoho-preview', date:'30 Oct 2026', title:'Payment reminders for Zoho Books customers, with a word-for-word preview',
    items:[
      { t:'Payment Chase works from your Zoho Books', what:'Margyn now reads your customers’ phone numbers and emails from Zoho Books, so Payment Chase can remind the customers on your Zoho invoices: one reminder per customer for everything they owe. A number you typed into Margyn is never overwritten.',
        how:'<b>Automations</b> → <b>Payment Chase</b> → <b>Configure</b>: <b>Customers from your books</b> is on for new setups. Numbers arrive with the next Zoho sync.', act:'agents' },
      { t:'See each reminder before it goes out', what:'The Chasing tab shows every customer’s next WhatsApp reminder, word for word, and when it goes out. On an account set not to send (a demo), each one is marked <b>Preview: not sent</b> and nothing reaches your customers.',
        how:'<b>Automations</b> → <b>Chasing</b> → <b>What goes out next</b>.', act:'agents' }
    ]
  },
  {
    id:'2026-10-27-honest-updates', date:'27 Oct 2026', title:'Steadier WhatsApp updates, and suppliers apart from commission and family',
    items:[
      { t:'Updates wait for Tally to finish syncing', what:'Margyn no longer reads your books while Tally is halfway through a sync, so an update can’t say late money fell and then rose again an hour later. If a sync is running, the update waits for it or holds until the next one.',
        how:'Nothing to do.', act:'agents' },
      { t:'No more updates that say nothing new', what:'An update that would repeat the last one, or compare a figure with itself (“down to ₹1.51 Cr from ₹1.51 Cr”), isn’t sent.',
        how:'Nothing to do. <b>Automations</b> → <b>Update log</b> shows what went out and why an update stayed quiet.', act:'agents' },
      { t:'Commission, salaries and family kept apart in Payables', what:'Commission agents, staff and the owner’s family kept under creditors in Tally are now marked as such. They still count in what you owe, but not in “Overdue to suppliers”, the bills due on Home, or “You owe suppliers” in your updates.',
        how:'<b>Payables</b>: they carry a <b>Commission</b>, <b>Salaries</b> or <b>Family and owners</b> label, with their own total at the top.', act:'payables' },
      { t:'A truer interest figure on each overdraft', what:'When most of an overdraft’s interest is booked to another ledger, Margyn no longer shows a misleading low rate for that account. The total cost of borrowing above it includes all your interest.',
        how:'<b>Cash</b> → <b>Overdraft and loans this year</b>.', act:'borrowing' }
    ]
  },
  {
    id:'2026-10-16-chase-onoff', date:'16 Oct 2026', title:'Choose which customers get payment reminders',
    items:[
      { t:'Reminders on or off, customer by customer', what:'Every customer on the Chasing list now has a Reminders switch. Turn it off and Margyn sends them no payment reminders, including for new invoices, until you turn it back on.',
        how:'<b>Automations</b> → <b>Chasing</b> → the <b>Reminders</b> switch next to the customer.', act:'agents' },
      { t:'WhatsApp updates read the right books', what:'When two systems are connected and one of them has no entries yet, Margyn’s updates, screens and answers now read the one that has your entries.',
        how:'Nothing to do.', act:'history' }
    ]
  },
  {
    id:'2026-10-14-new-look', date:'14 Oct 2026', title:'A calmer Margyn, with more room for your numbers',
    items:[
      { t:'A new look, the same app', what:'The page is now one white sheet on a warm background, with lighter lines and figures in the same typeface as everything else. Every page, button and figure is where it was; nothing was removed.',
        how:'Nothing to do. To get more room, press <b>«</b> next to the Margyn logo to fold the menu down to icons.', act:'home' },
      { t:'Margyn stays out of the way until you want it', what:'Margyn used to sit open on the right and take a third of the screen. It is now a slim strip with your Inbox count on it. It opens over the page, and a nudge is one quiet line at the bottom that steps back after a few seconds.',
        how:'Click the green <b>M</b> on the right, or press <kbd>⌘J</kbd>. To keep Margyn beside the page as before, open it and press <b>Pin open</b>.', act:'panel' },
      { t:'Home shows what Margyn is working on', what:'Margyn’s read of the business and your Pulse Score lead the page. Under them, one tile per job (Payments, Books, Close, GST, Forecast, Documents, Watch, Collections) says what is running now, what needs you and what was last done.',
        how:'Open <b>Home</b>. Click a tile to ask Margyn about it, or <b>All activity</b> for the day’s log.', act:'home' },
      { t:'Inbox: pick on the left, decide on the right', what:'Everything waiting on you is one list, and the item you pick opens beside it with its amount, the reason and the same Approve, Dismiss and “this is the one” buttons as before.',
        how:'Open <b>Inbox</b>. Use <kbd>↑</kbd> <kbd>↓</kbd> to move between items, and <b>Ask Margyn why</b> if you want the reasoning.', act:'inbox' },
      { t:'Long pages are now tabs', what:'<b>Cash</b> has Position, Forecast, Settlements and Payment gateways. <b>Ledger</b> has Entries, Position, Checks, Tally books and Balances. <b>Margin</b> has seven tabs. <b>Settings</b> has its sections down the left, and People and roles is now one of them. Each tab has its own link, so Back and bookmarks land where you were.',
        how:'Click a tab, or type its name in search (<kbd>⌘K</kbd>): “settlements”, “ledger balances”, “scoring”. You can also tell Margyn “open the forecast”.', act:'cash' },
      { t:'Reports has an overview', what:'Seven measures across the top (revenue, spend, profit, margin, cash, Pulse Score, GST leakage), one chart you can point at any one or two of them, and a plain list of what moved, worked out from your figures. Your saved charts and every ready-made report are on the next two tabs.',
        how:'Open <b>Reports</b>. Click a measure to chart it, then <b>Save to your charts</b> to keep it.', act:'analytics' },
      { t:'Tables read faster', what:'Receivables, Payables, Customers, Vendors and the Audit log open with a summary line, show status as a dot and a word, and load 50 rows at a time on long lists. Customers and Vendors can be filtered to those overdue.',
        how:'Open <b>Receivables</b>. Click a colour in the ageing bar’s key to see only that bucket.', act:'receivables' },
      { t:'On your phone', what:'A bar at the bottom has Home, Inbox, Margyn, Money and More. Margyn opens full screen, and tables become two-line rows with every field kept.',
        how:'Open Margyn on your phone. <b>More</b> has every other page.' }
    ]
  },
  {
    id:'2026-10-12-exact-to-tally', date:'12 Oct 2026', title:'Every customer and supplier matches their Tally ledger',
    items:[
      { t:'Receivables match each customer’s ledger to the rupee', what:'A customer whose open bills were within 1% of their ledger used to be shown at the bills’ total. They now follow the ledger exactly, like everyone else.',
        how:'Open <b>Receivables</b>. The total equals what Tally shows your customers owe.', act:'receivables' },
      { t:'Payables only list suppliers you owe today', what:'A party that was a supplier in last year’s Tally file but is not one this year is no longer shown as owed.',
        how:'Open <b>Payables</b>.', act:'payables' },
      { t:'Clearer labels', what:'<b>Runway</b> on Home is now called <b>Working-capital runway</b>, the yearly Net profit column says it is after stock, and the forecast’s customer table says its “owed” figure is from the start of today. Names with a stray line break from Tally now show cleanly.',
        how:'Nothing to do.' },
      { t:'Pulse Score fits a business that buys and sells goods', what:'Four vitals measured everything against your total monthly spend and your bank balance alone. That reads a distributor or manufacturer as at risk even when it is profitable, because the goods you buy come back as sales. Now: <b>Cash position</b> and <b>Working-capital runway</b> are in months of running costs (rent, salaries, interest), not cost of goods; <b>Payables due</b> is judged against the money you will have in 30 days (cash, undrawn overdraft and a month of collections); and <b>Net margin</b> is judged against what your gross margin can carry. Your score may move on your next reading.',
        how:'Open <b>Pulse Score</b> → <b>Show the math</b>. If you run on an overdraft, enter its limit on <b>Cash</b> so the undrawn part counts.', act:'scores' },
      { t:'Pulse Score no longer counts GST it can’t measure', what:'GST input credit at risk needs your purchases matched against GSTR-2B. Until a source supplies that, Margyn used to score it 100 out of 100, which lifted the Pulse Score. That vital is now left out and the other five share its weight, so the score can drop on your next reading without anything in your business changing.',
        how:'Open <b>Pulse Score</b>. A note under the vitals says when GST isn’t measured.', act:'scores' },
      { t:'Days to collect is one figure everywhere', what:'Pulse Score’s days sales outstanding now uses the same figure as Margin’s days to get paid (the last 90 days of sales).',
        how:'Open <b>Pulse Score</b> → <b>Days sales outstanding</b>.', act:'scores' },
      { t:'Cash flow: ledgers not yet sorted', what:'The table now shows two figures for each such ledger: all its entries, and the part that actually moved cash (the figure in the statement).',
        how:'Open <b>Cash flow</b> → <b>Not yet sorted</b>.', act:'cashflow' }
    ]
  },
  {
    id:'2026-10-11-this-year', date:'11 Oct 2026', title:'This year’s figures, and balances that are always today’s',
    items:[
      { t:'Margin shows this financial year', what:'If your Tally company holds more than one year, Margin used to add the years together. The figures at the top are now for this financial year (April to today), and a new <b>Year by year</b> table shows each year on its own.',
        how:'Open <b>Margin</b>. The dates under <b>Net sales</b> show the period; last year is in <b>Year by year</b>.', act:'margin' },
      { t:'Cash, loans and what you’re owed are as of today', what:'Many businesses keep one Tally company file per year. When last year’s file was the one open, Margyn took its balances as today’s and mixed up the two years. Margyn now keeps each year’s file apart, takes balances and open bills from the current year’s file, and when it only has last year’s balances it brings them to today from your entries since. Nobody needs to change anything in Tally.',
        how:'Nothing to do. <b>Cash</b>, <b>Cash flow</b>, <b>Receivables</b> and <b>Payables</b> all use today’s balances.' },
      { t:'A check that no invoice is missing', what:'Margyn now checks that your sales invoice numbers run without gaps. If a run of numbers is missing in a month, Margin and the data check say so, with how many.',
        how:'Open <b>Organisations and sources</b> → <b>Is all your data in?</b>', act:'connectors' },
      { t:'Days to get paid is truer', what:'It now uses the same “owed to you” figure as the rest of Margyn, and compares it with what customers were billed including GST.',
        how:'Open <b>Margin</b> → <b>Days to get paid</b>.', act:'margin' }
    ]
  },
  {
    id:'2026-10-09-faster-books', date:'9 Oct 2026', title:'Margin, Cash flow and the books check open much faster',
    items:[
      { t:'Your books are read once per sync', what:'Margyn used to read every entry in your books again each time you opened Margin, Cash flow, the books health check or asked a question. Now it reads them once after each sync from Tally and keeps that copy, so these pages open in a few seconds instead of half a minute. Every figure is still from your latest sync.',
        how:'Nothing to do. Open <b>Margin</b> or <b>Cash flow</b>; the first open after a new sync takes a little longer, every one after is quick.' },
      { t:'Margyn opens straight away', what:'Margyn now shows your last screen the moment you open it, then brings every figure up to date in the background, like WhatsApp opening on your last chats. That copy stays on your device only and is wiped when you sign out.',
        how:'Nothing to do. Open Margyn; the figures update by themselves a few seconds later.' }
    ]
  },
  {
    id:'2026-10-08-wa-paused', date:'8 Oct 2026', title:'When WhatsApp holds back an update',
    items:[
      { t:'Your update still reaches you', what:'WhatsApp sometimes pauses business messages to a number that has had many lately. When it pauses one of Margyn’s updates, Margyn now keeps it ready and sends it the moment you message Margyn on WhatsApp.',
        how:'Got a note that an update didn’t arrive? Send Margyn any message on WhatsApp (even “hi”) and the update comes straight through. Every update is also under <b>Conversations</b> → <b>Today’s updates</b>.' }
    ]
  },
  {
    id:'2026-10-07-books-health', date:'7 Oct 2026', title:'A books health check, every morning',
    items:[
      { t:'What your accountant should fix', what:'Every morning Margyn checks your books for the things that make them wrong: interest you paid filed as income, a month whose costs aren’t entered yet, an expense filed under Sales, cash in hand below zero, bills still open that were already paid, balances with no bill behind them, suppliers not kept bill by bill, money owed for over a year, and entries dated after today. Each one says what to fix and since when. Once it’s fixed in your books, it closes by itself.',
        how:'Open <b>Organisations and sources</b> → <b>Books health check</b>. Not one for you? Press <b>Ignore</b>; it comes back only if the amount changes by more than a quarter. Or ask Margyn: “what’s wrong in my books?”', act:'bookshealth' },
      { t:'Send it to your accountant', what:'One clean list of everything to fix, grouped and with amounts. Margyn never sends it by itself.',
        how:'<b>Books health check</b> → <b>Send to my accountant</b> → <b>Open in WhatsApp</b> (you press send) or <b>Copy</b>.', act:'bookshealth' }
    ]
  },
  {
    id:'2026-10-06-cash-flow', date:'6 Oct 2026', title:'Your cash flow statement, and how your overdraft and loans move',
    items:[
      { t:'Cash flow statement', what:'Where your cash came from and where it went, month by month this year, from every entry in your books. The owner view says what the money was for (customers, suppliers, salaries, assets, loans); the accountant view is the statement your CA or bank asks for, starting from profit. It checks itself against your books every time.',
        how:'Open <b>Cash flow</b> under Insight. Switch views at the top; <b>Export</b> gives your accountant a spreadsheet. Or ask Margyn: “why is cash down when I made a profit?”', act:'cashflow' },
      { t:'Overdraft and loans, day by day', what:'For each overdraft, cash credit and loan: what you owed at the end of every day this year, the peak, the average, how many days you used it, the interest the bank charged and what borrowing really costs you a year. Loans show whether they’re reducing, and EMIs already entered for later dates.',
        how:'<b>Cash</b> → <b>Overdraft and loans this year</b>. Press <b>Enter your limit</b> once to see how much of the limit you use and what’s left. Or ask Margyn: “how is my OD moving?”', act:'borrowing' }
    ]
  },
  {
    id:'2026-10-06-team-live', date:'6 Oct 2026', title:'Watch Margyn work, and work with your team',
    items:[
      { t:'See Margyn working', what:'Home’s “What I’m working on” now shows what is running this second, like syncing Zoho Books or checking payments, and under it what was just done, with the time. Margyn’s panel says what is running on every page.',
        how:'Open <b>Home</b> and look at “What I’m working on”.', act:'home' },
      { t:'See your team', what:'Faces next to the bell show who else is in Margyn and which page they are on. Open a customer or supplier and you see who else has it open, and when they are typing.',
        how:'Hover the faces next to the bell. Click them to manage your team.', act:'team' },
      { t:'A timeline and comments on every customer and supplier', what:'Timeline: everything about them from your apps, Margyn and your team, newest first. Comments: notes for your team. Write @Margyn to ask Margyn about them.',
        how:'<b>Customers</b> or <b>Vendors</b> → click a name → <b>Timeline</b> or <b>Comments</b>.', act:'customers' },
      { t:'An owner for everything in your Inbox', what:'Hand any item to a teammate. They get a card saying you handed it over, and so do you when Margyn or a teammate hands you something.',
        how:'<b>Inbox</b> → <b>Owner</b> under any item.', act:'inbox' },
      { t:'Approvals go to your apps', what:'Each approval is queued for the app it belongs in: a payment for Zoho Books, a journal for Tally. Until writing to an app is switched on, Margyn saves it and tells you to make the same change in that app.',
        how:'<b>Inbox</b> → <b>Sent to your apps</b>. What each app reads and writes: <b>Organisations and sources</b>.', act:'inbox' }
    ]
  },
  {
    id:'2026-10-05-updates-log', date:'5 Oct 2026', title:'See every WhatsApp update Margyn sent today',
    items:[
      { t:'Today’s updates', what:'A list of every update of the day: what went out and when, whether WhatsApp delivered it and it was read, and why Margyn stayed quiet or couldn’t send at a given time. Tap one to read exactly what was sent. Earlier days are one tap away.',
        how:'Conversations → WhatsApp updates → Today’s updates.', act:'history' }
    ]
  },
  {
    id:'2026-10-05-money-pulses', date:'5 Oct 2026', title:'Short money updates through the day',
    items:[
      { t:'Money pulses at 10:30, 12:30, 3 and 5', what:'Between the morning and evening updates, Margyn texts what moved since its last message: money in and out, what got better (a customer paid, late money down, a better-than-usual day) and what needs a look (more credit to a customer who is months late, a bill gone past due, an unusual payment out, a possible double entry, Tally not syncing). If nothing moved, it stays quiet, and it never sends more than four in a day.',
        how:'WhatsApp. Reply in your own words to ask about any line.', act:'history' },
      { t:'Today against a usual day', what:'The evening wrap now compares today’s collections, sales and payments with an average working day from the last four weeks, and says how late money moved.', how:'WhatsApp, around 7 pm.', act:'history' },
      { t:'Monday: last week in one look', what:'On Mondays the morning update adds last week against the week before, and the biggest money in and out.', how:'WhatsApp, Monday around 7:30 am.', act:'history' }
    ]
  },
  {
    id:'2026-10-05-daily-cadence', date:'5 Oct 2026', title:'Margyn’s WhatsApp updates now follow your day',
    items:[
      { t:'A fuller morning update', what:'Every morning: your bank and cash, what customers owe and how much is late, yesterday’s money in and out, what’s due this week, and where cash is likely to be in 7 days. Then up to three things that need you, mixed across collections, costs, sales and GST. Each one says why Margyn is raising it today and what it’s based on.',
        how:'WhatsApp, around 7:30 am. Preview it from Conversations → Preview today’s update.', act:'history' },
      { t:'Something you might have missed', what:'Each morning ends with one thing that’s hard to spot yourself, like a customer paying slower than they usually do, or a big customer quietly buying less.', how:'The “Worth knowing” line in the morning update.', act:'history' },
      { t:'Only changes during the day', what:'Around 10:30 am and 3 pm Margyn texts only if something changed, like a customer paying or a big payment going out. If nothing changed, it stays quiet.', how:'WhatsApp.', act:'history' },
      { t:'An evening follow-up', what:'In the evening Margyn checks each of the morning’s points again (paid, part paid, or nothing yet), sums up the day’s money, and tells you what’s due tomorrow.', how:'WhatsApp, around 7 pm. Reply with what a customer said and Margyn keeps it in mind.', act:'history' }
    ]
  },
  {
    id:'2026-10-04-receivables-tied', date:'4 Oct 2026', title:'What customers owe now matches Tally’s ledgers',
    items:[
      { t:'No more chasing paid bills', what:'Some customers’ bills were paid but never knocked off in Tally, so they looked overdue. Margyn now follows each customer’s ledger balance: bills already covered by payments are left out.',
        how:'Receivables (the note at the top says how much and for how many customers).', act:'receivables' },
      { t:'Nobody who owes you is missed', what:'Money a customer owes that Tally never split into bills now shows up too, dated from their invoices.', how:'Receivables and Customers.', act:'receivables' }
    ]
  },
  {
    id:'2026-10-04-data-check', date:'4 Oct 2026', title:'See that all your data is in',
    items:[
      { t:'Is all your data in?', what:'Margyn now checks, month by month, that every voucher Tally holds reached Margyn, that every ledger and open bill is stored, and that each one is counted somewhere in your figures. Anything that needs a look is listed in plain words.',
        how:'Organisations and sources → Is all your data in?', act:'connectors' },
      { t:'Salaries from Tally payroll', what:'Payroll vouchers in Tally are now counted in your running costs.', how:'Margin and Reports.', act:'margin' },
      { t:'Long lists stay whole', what:'Lists longer than 1,000 rows (conversations, ledger entries, invoices) were cut off at 1,000. They now load in full.', how:'Nothing to do.', act:'home' }
    ]
  },
  {
    id:'2026-10-04-payables-from-supplier-balances', date:'4 Oct 2026', title:'Everything you owe suppliers, not just a few bills',
    items:[
      { t:'Payables from your supplier balances', what:'If Tally doesn’t keep your suppliers’ bills one by one, Payables used to show only the few bills Tally did keep. Margyn now works out what you owe each supplier from your purchases and payments, oldest bills paid first, so every supplier shows up.',
        how:'Payables, or ask Margyn “what do I owe suppliers?”', act:'payables' },
      { t:'A cash floor that fits your business', what:'The forecast now warns you when cash is set to fall below where it usually bottoms out, instead of two weeks of spend. Set your own in Adjust.',
        how:'Cash → 13-week cash forecast → Adjust.', act:'cash' },
      { t:'Clearer report charts', what:'Margin now shows as dots on its own % scale beside the rupee bars, and the current month is marked “so far”.',
        how:'Reports.', act:'reports' }
    ]
  },
  {
    id:'2026-10-04-forecast-learned', date:'4 Oct 2026', title:'A cash forecast that learns from your books',
    items:[
      { t:'Learned, not assumed', what:'The 13-week forecast now learns from every entry in your books: how each customer actually pays (even the slow ones), how you pay suppliers, what you pay every month, and EMIs already entered for later dates.',
        how:'Cash → 13-week cash forecast.', act:'cash' },
      { t:'It checks itself', what:'Margyn re-makes the forecast as of each of your past weeks, using only what was known then, and compares it with what actually happened. The shaded range is as wide as it has really been off.',
        how:'Cash → How Margyn built this → Its track record.', act:'cash' },
      { t:'Week by week this year', what:'Cash, what customers owe, what you owe suppliers and days to collect, at the end of every week this year.',
        how:'Cash → Week by week this year.', act:'cash' },
      { t:'Your own assumptions are still there', what:'Prefer to set the figures yourself? Switch the forecast to “My own assumptions”.',
        how:'Home or Cash → forecast → Adjust.', act:'cash' }
    ]
  },
  {
    id:'2026-10-04-figures-from-the-books', date:'4 Oct 2026', title:'Every figure now agrees with your books',
    items:[
      { t:'Cash history from your books', what:'Cash, its change and the cash chart now come from your books day by day, so an old reading can’t make cash look like it jumped or fell. Runway and the Pulse Score follow.',
        how:'Home and Cash: the cash chart shows the last 90 days.', act:'cash' },
      { t:'A forecast that spreads what’s overdue', what:'Money customers already owe comes in over the next four weeks instead of all at once in week 3, and very old supplier bills that are likely disputed are left out (the forecast says how much).',
        how:'Cash → 13-week forecast. Change the assumptions there.', act:'cash' },
      { t:'Reports month by month from the books', what:'Revenue, spend and profit are each month’s own figures; cash is the balance at the end of each period. A month still in progress is marked and has no margin %.',
        how:'Reports.', act:'analytics' },
      { t:'CFO pack opens on the last full month', what:'The pack now covers every month in your books, and opens on last month instead of a month only a few days old.',
        how:'CFO pack → Month.', act:'cfopack' },
      { t:'Honest WhatsApp status', what:'Automations and Home now show whether each WhatsApp message is really going out. Margyn updates are listed with what WhatsApp delivered.',
        how:'Automations, or Admin → Channel health.', act:'agents' },
      { t:'Zoho Books and Odoo books, read the same way', what:'Margin, Reports, the CFO pack, Margyn’s answers and Margyn updates now read your books whether you keep them in Tally, Zoho Books or Odoo. With two connected, Margyn uses one everywhere and shows the other beside it, never added together.',
        how:'Margin. Ask Margyn anything about your books.', act:'margin' }
    ]
  },
  {
    id:'2026-10-04-books-as-of-today', date:'4 Oct 2026', title:'Cash as of today, not as of March',
    items:[
      { t:'Entries made ahead don’t count yet', what:'If your accountant enters EMIs or post-dated payments in Tally ahead of time, Tally takes them out of your bank balance straight away. Margyn now shows your cash, loans and costs as of today, and lists what’s already entered for later dates.',
        how:'Cash page, or ask Margyn “What payments are already entered for later?”', act:'cash' }
    ]
  },
  {
    id:'2026-10-04-delivery-receipts', date:'4 Oct 2026', title:'Know that each WhatsApp actually arrived',
    items:[
      { t:'Delivered, read, or why not', what:'Every update Margyn sends now shows what WhatsApp itself reported: delivered, read, or didn’t arrive and the reason. An update that doesn’t arrive is tried again next time instead of being counted as sent. Payment reminders to customers are tracked the same way.',
        how:'Conversations → Margyn noticed: the “Last update” line and the label under each point.', act:'history' }
    ]
  },
  {
    id:'2026-10-04-updates-and-times', date:'4 Oct 2026', title:'Sharper WhatsApp updates, and the right times everywhere',
    items:[
      { t:'Times in the app are correct', what:'Dates and times were showing 5½ hours late (an evening sync could read as after midnight). Every time is now India time. New entries and invoices made before 5:30 am also get today’s date, not yesterday’s.',
        how:'Nothing to do. Check “last synced” on any page.', act:'home' },
      { t:'WhatsApp updates you can act on', what:'Each update says when your Tally books are from, the money that came in, your bank and overdraft, then at most three things, one per customer, each with the amount, the bill and how late it is. “More than a month late” is kept apart from bills that only just fell due. A customer who paid this week isn’t sent as “chase them”. Points don’t repeat unless they get worse, and then the update says by how much.',
        how:'Conversations → Margyn noticed → Preview today’s update shows the next one exactly as it would go out, without sending it.', act:'history' },
      { t:'You always know who gets them', what:'The switch now reads Off, Test on Margyn’s phone, or Send to [owner]’s WhatsApp with the last four digits, and asks before it starts texting the owner.',
        how:'Conversations → Margyn noticed → WhatsApp updates.', act:'history' }
    ]
  },
  {
    id:'2026-10-03-explains-like-an-accountant', date:'3 Oct 2026', title:'Margyn explains every number',
    items:[
      { t:'Ask how any figure is worked out', what:'Margyn now shows the formula, the actual amounts that went into it, which system each one came from and whether your sources agree. Runway, cash, Pulse Score, margin, receivables, the cash forecast, GST, DSO and more.',
        how:'Ask “How is my runway calculated?” or “Why is my Pulse Score 59?” in the Margyn panel, on a call or on WhatsApp.', act:'home' },
      { t:'Margyn sees and works the whole screen', what:'On any page it can read what’s there, scroll, and press buttons like Save as PDF or a tab. Anything that changes your data still waits for your OK.',
        how:'Say “What does this say?” or “Click Save as PDF”.', act:'home' }
    ]
  },
  {
    id:'2026-10-03-follow-through', date:'3 Oct 2026', title:'Margyn comes back to you on its own',
    items:[
      { t:'Long answers report back', what:'When a question takes time, Margyn says it’s still on it after a few seconds and tells you the answer the moment it’s ready, on a call or in the panel, without you asking again. If you’ve looked away, a note by the Margyn button says it’s done.',
        how:'Ask something big, like “Why did margin drop this quarter?”, and carry on.', act:'home' },
      { t:'Heard the first time', what:'On a call, Margyn now decides you’ve finished speaking sooner and always answers, so you don’t have to repeat yourself. Typed messages sent while it’s busy are kept and answered next, not dropped.',
        how:'Press Talk, or type two questions back to back.', act:'home'},
      { t:'Talks like a person', what:'On a call, pause to think and Margyn waits. Cut in and it stops, answers you, then offers to finish what it was saying. It keeps track of everything you asked on the call and comes back to anything still open.',
        how:'Press Talk and just talk: interrupt it, change topic, come back.', act:'home' }
    ]
  },
  {
    id:'2026-10-03-navigator', date:'3 Oct 2026', title:'Type where you want to go, in any words',
    items:[
      { t:'Search understands what you mean', what:'Press ⌘K (Ctrl+K on Windows) and type the way you talk: “who owes me money”, “GST kholo”, “bills I have to pay”. Margyn puts the right page at the top as Best match, even with typos or in Hinglish.',
        how:'Press ⌘K, type, then Enter.', act:'home' }
    ]
  },
  {
    id:'2026-10-03-ask-your-books', date:'3 Oct 2026', title:'Ask your books anything',
    items:[
      { t:'Margyn reads every Tally entry', what:'Sales for any month or the whole year, profit, costs by ledger, a customer’s or vendor’s full story, product margins, who owes what and how late, cash, overdraft, interest and GST. In plain words, typed, spoken or on WhatsApp.',
        how:'Ask “How much did I sell this year?”, “Tell me about Alkem” or “Which products make me the most margin?” in the Margyn panel or on WhatsApp.', act:'home' },
      { t:'One place for every conversation', what:'Conversations now holds your app chats, calls and WhatsApp chats together, the questions you’ve asked sorted by topic, and the ones Margyn couldn’t answer before, with one tap to ask again.',
        how:'Open Conversations in the menu.', act:'history' },
      { t:'Margyn tells you what it noticed', what:'Margyn reads your books on its own and lists what needs a look: overdue money, customers who stopped ordering, bills over a year old, an unfinished month, GST due. Switch on WhatsApp updates and it texts you at most three points, mornings and evenings.',
        how:'Conversations > Margyn noticed. Reply STOP ALERTS on WhatsApp any time.', act:'history' },
      { t:'Kits, branches and more on Margin', what:'Kits you put together now have a cost (from their parts), so their margin shows. Margin also shows sales by branch, how much your biggest customers make up, and what else the books say.',
        how:'Open Margin under Insight.', act:'margin' }
    ]
  },
  {
    id:'2026-10-02-margyn-brain', date:'2 Oct 2026', title:'A sharper Margyn',
    items:[
      { t:'Margyn runs on Claude’s newest models', what:'Chat, WhatsApp, the daily briefing, findings and file import now use Claude Sonnet 5.5, and Deep answers use Claude Opus 5.5. Answers are sharper and less likely to be cut off.',
        how:'Ask Margyn anything, as before.', act:'home' },
      { t:'Margyn knows Margin and Channel health', what:'Ask “are my reminders actually going out?”, “how much did you recover after chasing?” or “what’s my gross margin?” and Margyn reads those pages for you, or opens them.',
        how:'Ask in the Margyn panel, typed or by voice.', act:'channels' }
    ]
  },
  {
    id:'2026-10-02-figures-check', date:'2 Oct 2026', title:'Every screen checked against your books',
    items:[
      { t:'Receivables ageing by invoice', what:'Receivables and Payables now age each invoice on its own. Before, a customer’s whole balance went into the bucket of their oldest invoice, so one old bill could make a big balance look 90+ days late. Home’s “past 60 days” uses the same rule.',
        how:'Open Receivables and look at the four age buckets.', act:'receivables' },
      { t:'CFO pack shows each month’s real P&L', what:'With Tally connected, revenue, spend and profit in the CFO pack are that month’s own figures from your books, compared with the month before.',
        how:'Open the CFO pack and pick a month.', act:'cfopack' },
      { t:'GST due, estimated from your books', what:'GST payable now shows last month’s output tax less input credit from your Tally duty ledgers, marked as an estimate. Where nothing measures a GST figure it says n/a instead of ₹0.',
        how:'See it on Home and on GST and tax.', act:'gst' },
      { t:'Months with costs not yet booked are flagged', what:'If a month’s running costs are far below a usual month (salaries or rent not entered yet), Margin marks it and its profit is left out of your averages.',
        how:'Open Margin, Month by month.', act:'margin' }
    ]
  },
  {
    id:'2026-10-02-tally-pulse-figures', date:'2 Oct 2026', title:'Pulse Score now runs on your real Tally figures',
    items:[
      { t:'Burn, profit and runway from Tally’s monthly P&L', what:'Revenue, monthly spend and profit on Home and in the Pulse Score now come from Tally’s own month-by-month P&L (average of the last six closed months), and update after every sync. Before, they could stay stuck at an early figure.',
        how:'Nothing to do. Open Home after the next Tally sync.', act:'home' },
      { t:'Sweep deposits count as cash', what:'Money your bank sweeps into a linked deposit (a “sweep” ledger under Deposits in Tally) is now counted in Cash, because the bank moves it back to your current account on its own.',
        how:'See each account on the Cash page.', act:'cash' }
    ]
  },
  {
    id:'2026-10-02-tally-agent-full-year', date:'2 Oct 2026', title:'Your whole financial year from Tally, checked against Tally',
    items:[
      { t:'Every voucher of the year, not just today’s', what:'The Tally agent now reads the full financial year month by month, and checks each month against Tally’s own voucher count. Margin shows “matches Tally’s own voucher count” when everything arrived.',
        how:'Install the new agent once on the PC that runs Tally (Connectors, Tally card, “download the new agent”). Pairing is kept. It updates itself from then on.', act:'connectors' },
      { t:'Deleted or edited vouchers stay in step', what:'If a voucher is changed or deleted in Tally, Margyn changes or removes it on the next sync, so ledgers keep tying out to Tally.',
        how:'Nothing to do. It happens on every sync.' },
      { t:'New financial year, no re-pairing', what:'When you open next year’s company in Tally (for example “… (2027-28)”), the agent moves to it by itself.',
        how:'Nothing to do.' }
    ]
  },
  {
    id:'2026-10-01-tally-first', date:'1 Oct 2026', title:'Your Tally books now drive everything',
    items:[
      { t:'No upload needed for scores and charts', what:'If Tally is connected, Margyn now builds your first Pulse Score straight from it, and Reports draws your months from Tally instead of waiting for two uploads.',
        how:'Open Reports or Pulse Score after your first Tally sync.' },
      { t:'Receivables, payables, Cash and GST read your whole book', what:'Totals used to be worked out from only the first few hundred entries. They now cover every open bill and every bank, cash and GST ledger.',
        how:'Open Receivables, Payables, Cash or GST and tax.' },
      { t:'No more absurd percentages', what:'When the sales side is incomplete, Margin hides the margin and days-to-pay and tells you why, instead of showing nonsense.',
        how:'Open Margin under Insight.', act:'margin' }
    ]
  },
  {
    id:'2026-10-01-password-reset', date:'1 Oct 2026', title:'Forgot your password?',
    items:[
      { t:'Reset it yourself', what:'If you can’t remember your password, you can now set a new one without asking us. We email you a link; it opens a screen where you choose the new password.',
        how:'On the log-in screen click “Forgot password?”, enter your email, then open the link we send you.' }
    ]
  },
  {
    id:'2026-09-30-margin-page', date:'30 Sept 2026', title:'See how much you really keep',
    items:[
      { t:'A Margin page, built from your Tally books', what:'Sales, purchases, running costs and profit month by month, plus returns, freight, who is slow to pay and what that waiting costs you. It uses only what your Tally agent already sends, so nothing new to install.',
        how:'Open Margin under Insight.', act:'margin' },
      { t:'It tells you how far to trust it', what:'Everything comes from one source, so each figure is labelled as a signal until bank and GST agree. If a ledger can’t be placed in the profit and loss, Margyn asks you once and remembers.',
        how:'Scroll to “Margyn needs your help” and confirm the ledgers it lists.' }
    ]
  },
  {
    id:'2026-09-30-smoother-calls', date:'30 Sept 2026', title:'Smoother calls with Margyn',
    items:[
      { t:'Everything in Roman letters', what:'What you say and what Margyn says now always shows in Roman letters, even when you speak Hindi. Margyn talks English by default, switches to easy Hinglish when you do, and switches back when you speak English.',
        how:'Just talk. Say “English please” to keep it in English.', act:'talk' },
      { t:'One hello, not three', what:'Starting a call from the Margyn panel gets a quick hi instead of a recap. Coming back within half an hour gets a short hello, not a “welcome back”.',
        how:'Nothing to do.' },
      { t:'Fewer silences', what:'Margyn waits for you to finish before answering, and always tells you what it just did. It can also open a customer or vendor who has nothing outstanding.',
        how:'Say “open Sanjay Pandey”, then “close this”.' },
      { t:'“Scroll down”', what:'Margyn can scroll the page or the side panel for you, or jump to a section by name. Background noise no longer shows up as words, and Margyn says hello once.',
        how:'Say “scroll down”, “go to the bottom” or “show me the forecast part”.' }
    ]
  },
  {
    id:'2026-09-30-hindi-close', date:'30 Sept 2026', title:'Speak Hindi, and ask Margyn to close things',
    items:[
      { t:'Hindi and Hinglish, written the way you say them', what:'When you talk to Margyn in Hindi or Hinglish, what you said now shows in Roman letters, not Urdu or another script. Margyn always understood you; now the written line matches.',
        how:'Just talk. Mix Hindi and English however you like.', act:'talk' },
      { t:'“Close this”', what:'Margyn can close whatever is open: the customer or vendor side panel, a pop-up, a card in the conversation, the page it opened, or the Margyn panel itself.',
        how:'Say or type “close this”, “close the side panel”, “go back”, or “band kar do”. “Close Margyn” hides the panel.' }
    ]
  },
  {
    id:'2026-09-30-one-margyn', date:'30 Sept 2026', title:'One Margyn, in one place',
    items:[
      { t:'The Margyn panel', what:'Margyn now sits on the right of every page. Type or talk in the same conversation, and whatever Margyn shows you (your P&L, who owes you, cash, a customer) appears right there, without leaving your page.',
        how:'Press <kbd>⌘</kbd> <kbd>J</kbd> (or <kbd>Ctrl</kbd> <kbd>J</kbd>), or choose <b>Margyn</b> in the top bar. Press <b>Talk</b> to speak instead of typing.', act:'panel' },
      { t:'Margyn can do more when you type', what:'Typed questions now get everything a call could do: open a page, draw a view, filter a list, open a customer, fill in and save a form, sync a source. You see each step as Margyn does it.',
        how:'Type “show me who owes us more than 60 days” or “add a vendor called Gupta Packaging”.' },
      { t:'Margyn says hello, and speaks up', what:'When you come back, Margyn tells you what happened while you were away and what needs you. If something goes wrong (a source stops syncing, cash is heading below your floor, a customer passes 60 days), Margyn tells you, at most a few times a day.',
        how:'Nothing to do. Choose <b>Later</b> on a note and Margyn won’t repeat it for a day. Set what Margyn calls you under <b>Profile</b>.' },
      { t:'Home is Margyn’s desk', what:'Home opens with Margyn’s read of the business, what it runs on its own, what needs your OK and what it’s working on. Your figures follow below.',
        how:'Open <b>Home</b>. Tap anything under “What I’m working on” to ask about it.' },
      { t:'One Margyn, not several bots', what:'Payment reminders, reconciliation and reading forwarded documents are all Margyn’s work now, with one voice. The old agent threads are under <b>Conversations</b>, and the background work is under <b>Automations</b>.',
        how:'Open <b>Conversations</b> to reread anything, then choose <b>Continue in Margyn</b>.' }
    ]
  },
  {
    id:'2026-09-30-channel-health', date:'30 Sept 2026', title:'See which messages are actually reaching people',
    items:[
      { t:'Channel health', what:'A new page shows whether your Opening and Closing Bell, payment chases and the CFO pack email are delivering. A message template WhatsApp hasn’t approved used to fail without a word; now it shows as not delivering, with the reason, and appears in your notifications.',
        how:'Open Channel health under Admin in the left menu, or press ⌘K and type “channel health”.' },
      { t:'Paid after Margyn chased', what:'The same page adds up the invoices that closed as paid after Margyn had chased them, and shows what is still being chased and what customers have promised.',
        how:'Open Channel health. It counts payments that followed a chase; it can’t prove the customer wouldn’t have paid anyway.' }
    ]
  },
  {
    id:'2026-09-30-open-items', date:'30 Sept 2026', title:'Receivables and payables count only what’s really open',
    items:[
      { t:'Drafts, voided and cancelled invoices no longer count', what:'A Zoho draft or voided invoice, or an Odoo draft or cancelled one, isn’t money anyone owes. They’re now left out of Receivables, Payables, the forecast, Ask Margyn and WhatsApp.',
        how:'Nothing to do. If a total went down today, this is why. They still show in Zoho or Odoo themselves.' },
      { t:'Deleted in Odoo, closed in Margyn', what:'An invoice or bill deleted in Odoo is now closed in Margyn on the next sync, the way Zoho and Tally already work. Its original amount stays on record.',
        how:'Nothing to do. It happens with the nightly Odoo sync.' }
    ]
  },
  {
    id:'2026-09-30-team-who', date:'30 Sept 2026', title:'See who did what, on every channel',
    items:[
      { t:'The Audit log names the person', what:'Every entry that’s added, settled or imported, and every change to your team, now shows who did it and whether it was in the app, by voice or on WhatsApp.',
        how:'Open <b>Audit log</b> under Admin. Search a name to see everything that person changed.' },
      { t:'One person, app and WhatsApp', what:'Link someone’s WhatsApp number to their login and Margyn treats them the same on both: a Viewer can ask on WhatsApp but not change anything, an Approver can approve.',
        how:'<b>Settings</b>, then <b>App logins</b>. Choose <b>Access</b> next to the person and enter their WhatsApp number.', act:'team' },
      { t:'Your own view', what:'People on your team can adjust their own forecast and metric choices without changing yours.',
        how:'Nothing to do. Your settings stay the business’s defaults.' }
    ]
  },
  {
    id:'2026-09-29-team-logins', date:'29 Sept 2026', title:'Your team can now sign in as themselves',
    items:[
      { t:'Invite your team', what:'Your finance lead, an approver or your CA can each have their own login. Margyn knows who is signed in and shows each person only what their role allows.',
        how:'Open <b>Settings</b>, then <b>App logins</b>. Enter their email, pick a role and choose <b>Create invite</b>. Send them the link or the code.', act:'team' },
      { t:'Joining with a code', what:'The person signs in with the email the invite was sent to and goes straight into your business.',
        how:'Open the link, or after signing in choose your initials at the top right, then <b>Join a team with a code</b>.' },
      { t:'Roles you can fine-tune', what:'Admin, Finance, Approver, Viewer and Advisor (CA). Turn any single permission on or off for one person, or suspend them in a click.',
        how:'In <b>App logins</b>, choose <b>Access</b> next to the person.' },
      { t:'Every open invoice, counted', what:'Receivables, Payables, Customers and Vendors now count every open invoice from Zoho, Tally and Odoo, not the first few hundred. Ask Margyn and WhatsApp use the same figures as the screen.',
        how:'Nothing to do. If a source is ever too large or can’t be read, the page says so in a line above the list.' }
    ]
  },
  {
    id:'2026-09-27-voice-keys', date:'27 Sept 2026', title:'Talking to Margyn got faster and more hands-free',
    items:[
      { t:'Start and end a call from the keyboard', what:'Talk to Margyn from anywhere in the app without reaching for the mouse.',
        how:'Press <kbd>⌥</kbd> <kbd>M</kbd> (or <kbd>Ctrl</kbd> <kbd>M</kbd>) to start. Press it again, or <kbd>Esc</kbd>, to end the call.', act:'talk' },
      { t:'Say goodbye and the call ends', what:'No need to find the End button.',
        how:'Say “Thank you, that’s all”, “Okay, that was it” or “End the conversation”.' },
      { t:'Margyn fills in and saves forms for you', what:'New customers, new vendors and ledger entries can be done start to finish by voice.',
        how:'Say “Add a vendor called Sanjay Pandey, phone 98565 25560”, then “Save it”.' },
      { t:'Connector status in a second', what:'Ask whether a source is working and hear when it last synced. When a sync finishes, Margyn tells you without being asked.',
        how:'Say “Is my Zoho connector working?” or “Sync Zoho”.' },
      { t:'A tidier workspace', what:'The floating workspace clears when you move to another page, and a change you’ve approved leaves after a few seconds.',
        how:'Nothing to do. Say “Clear the workspace” to empty it any time.' },
      { t:'CFO pack summaries match the pack', what:'A summary of the CFO pack now uses the month on screen, so every figure matches the pack.',
        how:'Open the CFO pack and say “Summarise this”.' }
    ]
  }
];
const MG_WN_KEY = 'whats_new_seen', MG_WN_LS = 'margyn_whats_new_seen';
const MG_WN_ACTS = {
  bookshealth:{ label:'Open the books check', run:() => { if(typeof mgShowBooksHealth === 'function') mgShowBooksHealth(); } },
  panel:{ label:'Open Margyn', run:() => { if(typeof mgrOpen === 'function') mgrOpen(true); } },
  margin:{ label:'Open Margin', run:() => { if(typeof showView === 'function') showView('margin'); } },
  cashflow:{ label:'Open Cash flow', run:() => { if(typeof showView === 'function') showView('cashflow'); } },
  borrowing:{ label:'Open Cash', run:() => { if(typeof showView === 'function') showView('cash'); setTimeout(() => { const el = document.getElementById('mgBorrowHist'); if(el) el.scrollIntoView({ behavior:'smooth', block:'start' }); }, 120); } },
  home:{ label:'Open Home', run:() => { if(typeof showView === 'function') showView('home'); } },
  analytics:{ label:'Open Reports', run:() => { if(typeof showView === 'function') showView('analytics'); } },
  receivables:{ label:'Open Receivables', run:() => { if(typeof showView === 'function') showView('receivables'); } },
  cfopack:{ label:'Open CFO pack', run:() => { if(typeof showView === 'function') showView('cfopack'); } },
  gst:{ label:'Open GST and tax', run:() => { if(typeof showView === 'function') showView('gst'); } },
  cash:{ label:'Open Cash', run:() => { if(typeof showView === 'function') showView('cash'); } },
  connectors:{ label:'Open Connectors', run:() => { if(typeof showView === 'function') showView('connectors'); } },
  inbox:{ label:'Open Inbox', run:() => { if(typeof showView === 'function') showView('inbox'); } },
  customers:{ label:'Open Customers', run:() => { if(typeof showView === 'function') showView('customers'); } },
  talk:{ label:'Try it now', run:() => { if(typeof openRealtimeOverlay === 'function') openRealtimeOverlay(); } },
  team:{ label:'Invite someone', run:() => { if(typeof showView === 'function') showView('settings'); setTimeout(() => { const m = document.getElementById('setTeamMount'); if(m) m.scrollIntoView({ block:'start' }); }, 120); } }
};

function mgWnSeen(){
  let v = null;
  try { v = typeof mgPrefGet === 'function' ? mgPrefGet(MG_WN_KEY, null) : null; } catch(e){}
  if(!v){ try { v = localStorage.getItem(MG_WN_LS); } catch(e){} }
  return v || null;
}
function mgWnMarkSeen(id){
  try { localStorage.setItem(MG_WN_LS, id); } catch(e){}
  try { if(typeof mgPrefOn === 'function' && mgPrefOn()) mgPrefSet(MG_WN_KEY, id); } catch(e){}
}
/* Releases the user hasn't seen, newest first. */
function mgWnUnseen(){
  const seen = mgWnSeen();
  if(!seen) return MG_RELEASES.slice(0, 1);
  const i = MG_RELEASES.findIndex(r => r.id === seen);
  return (i < 0 ? MG_RELEASES.slice(0, 1) : MG_RELEASES.slice(0, i)).slice(0, 3);
}

/* force: open from the palette even when everything has been seen. */
function mgWhatsNew(force){
  if(document.querySelector('.mg-wn-scrim')) return;
  const list = force ? MG_RELEASES.slice(0, 1) : mgWnUnseen();
  if(!list.length) return;
  const items = list.flatMap(r => r.items);
  const head = list[0];
  const prevFocus = document.activeElement;
  const scrim = document.createElement('div');
  scrim.className = 'mg-wn-scrim';
  scrim.innerHTML =
    '<div class="mg-wn" role="dialog" aria-modal="true" aria-labelledby="mgWnTitle">' +
      '<div class="mg-wn-h"><div class="mg-wn-kicker">What’s new · ' + escapeHtml(head.date) + '</div>' +
        '<h3 id="mgWnTitle">' + escapeHtml(head.title) + '</h3>' +
        '<p>' + (list.length > 1 ? escapeHtml(list.length + ' updates since you were last here.') : 'Here’s what changed and how to use it.') + '</p></div>' +
      '<div class="mg-wn-list">' + items.map((it, i) =>
        '<div class="mg-wn-item"><div class="mg-wn-n">' + (i + 1) + '</div><div>' +
          '<b>' + escapeHtml(it.t) + '</b><div class="what">' + escapeHtml(it.what) + '</div>' +
          '<div class="how"><span>How</span>' + it.how + '</div>' +   // `how` is our own copy above; it carries <kbd> markup
          (it.act && MG_WN_ACTS[it.act] ? '<button type="button" class="mg-btn" data-wn-act="' + it.act + '">' + escapeHtml(MG_WN_ACTS[it.act].label) + '</button>' : '') +
        '</div></div>').join('') + '</div>' +
      '<div class="mg-wn-f"><small>Find this again: search “What’s new”.</small><button type="button" class="mg-btn primary" data-wn-ok>Got it</button></div>' +
    '</div>';
  document.body.appendChild(scrim);
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    scrim.remove();
    mgWnMarkSeen(MG_RELEASES[0].id);
    if(prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch(e){}
  };
  const onKey = e => { if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  scrim.addEventListener('click', e => {
    const a = e.target.closest('[data-wn-act]');
    if(a){ close(); MG_WN_ACTS[a.dataset.wnAct].run(); return; }
    if(e.target === scrim || e.target.closest('[data-wn-ok]')) close();
  });
  scrim.querySelector('[data-wn-ok]').focus();
  if(typeof mtrack === 'function') mtrack('whats_new_shown', { release:MG_RELEASES[0].id, forced:!!force });
}

/* Once the app has loaded for a signed-in user, show anything new. Waits a
   beat so it lands on a drawn page, and never on top of another dialog. */
(function(){
  let checked = false;
  const base = refreshAll;
  refreshAll = async function(){
    const out = await base.apply(this, arguments);
    if(!checked && typeof currentUser !== 'undefined' && currentUser){
      checked = true;
      // Margyn's greeting (25-margyn.js) announces what's new in the panel
      // now, with a button for this card; it only pops up on its own without it.
      if(typeof mgrGreet !== 'function') setTimeout(() => { if(!document.querySelector('.mg-dialog-scrim') && !(typeof vxActive !== 'undefined' && vxActive)) mgWhatsNew(false); }, 1200);
    }
    return out;
  };
})();
