/** Run: node api/_lib/__tests__/whatsappStopUpdates.test.js — "stop the updates" in anyone's own words (5 Dec 2026, Yash). No network. */
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.SUPABASE_ANON_KEY = 'anon';
let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n)); };
const A = require('../whatsappAgent');

for (const t of ['Stop sending me updates from now on', 'STOP ALERTS', 'stop alerts', 'Stop', 'stop please', 'Unsubscribe',
  'Please stop these messages', "Don't send me these updates", 'dont send me updates anymore', 'Stop the daily updates',
  'No more updates please', 'Too many messages yaar', 'mute this', 'Turn off the morning update', 'Pause updates',
  'I don\'t want these messages', 'updates mat bhejo', 'bas karo', 'Remove me from these', 'Stop sending these 🙏',
  'Please don\'t message me', 'Stop sending me the evening wrap']) {
  check(`"${t}" stops the updates`, A.updatesIntent(t) === 'stop');
}
for (const t of ['START ALERTS', 'Start updates', 'Resume', 'Start sending me updates again', 'Turn on the morning update',
  'send me updates again', 'resume alerts']) {
  check(`"${t}" starts the updates`, A.updatesIntent(t) === 'start');
}
for (const t of ['Hey', 'Who owes me the most?', 'Stop chasing Gupta Exports', 'stop the reminder to Mehta Traders',
  "don't send the reminder to Nair Retail", 'Send me the update', 'Full update!', 'why did sales stop in October?',
  'What is my cash?', 'Stop payment to the supplier', 'yes', 'ok', 'Can you send this to my accountant?',
  'kitna paisa aana hai', 'Show me the update']) {
  check(`"${t}" is not about stopping updates`, A.updatesIntent(t) === null);
}
check('the model has set_my_updates for anything the words miss', A.ALL_TOOLS.some(t => t.name === 'set_my_updates'));
const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'whatsappAgent.js'), 'utf8');
check('the prompt says act on the newest message and never ignore a stop', /ANSWER THE NEWEST MESSAGE/.test(src) && /Never ignore it/.test(src));
check('a stop is handled before any saved update is sent', src.indexOf('const updatesWish = updatesIntent(cleanText)') < src.indexOf('takePending(fromPhone)'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
