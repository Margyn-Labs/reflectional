// Windows only. Usage: node lockout.win.test.js <config file> <step>. Prints what the agent would see.
const c = require(require('path').resolve(process.argv[2]));
const step = process.argv[3];
if (step === 'pair') { try { c.save({ installKey: 'k-' + Date.now(), company: 'Test Co' }); console.log('save: ok'); } catch (e) { console.log('save: FAILED ' + e.code); } }
const key = c.load().installKey;
console.log(`user=${process.env.USERDOMAIN}\\${process.env.USERNAME} pc=${process.env.COMPUTERNAME} key readable: ${key ? 'YES' : 'NO'}`);
if (step === 'must-read' && !key) process.exit(1);
