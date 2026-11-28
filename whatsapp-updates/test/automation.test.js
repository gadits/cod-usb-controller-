'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Store } = require('../src/store');
const { createFormatter } = require('../src/messages');
const { ConsoleTransport } = require('../src/whatsapp');
const { Notifier } = require('../src/notifier');
const { Monitors, checkHttp, checkTcp } = require('../src/monitors');
const { EmailIngest, classify, senderAllowed } = require('../src/email');

const GROUP = '120363000000000001@g.us';
function setup(settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auto-'));
  const config = { timezone: 'Asia/Jerusalem', brandName: 'מוקד', footer: '', sendDelayMs: 0 };
  const store = new Store(dir, { groupIds: [GROUP], dailySummaryTime: '08:00', dailySummaryEnabled: false, sendEmptySummary: true, groupCommandsEnabled: true, welcomeEnabled: true, followUpHours: 3, ...settings });
  const transport = new ConsoleTransport();
  transport.send = async (chatId, text) => { transport.sent.push({ chatId, text }); };
  transport.setStatus('ready');
  const notifier = new Notifier({ store, transport, format: createFormatter(config), config });
  return { dir, store, transport, notifier };
}
const flushed = () => new Promise(r => setTimeout(r, 20));

test('ניטור: נפתח רק אחרי 3 כישלונות, נסגר אחרי 2 הצלחות', async () => {
  const { dir, notifier, transport, store } = setup();
  let up = true;
  const mon = new Monitors({ dataDir: dir, notifier, checkers: { http: async () => { if (!up) throw new Error('אין תגובה'); return 42; } } });
  const m = mon.add({ name: 'אתר החברה', target: 'https://example.co.il', location: 'כל הלקוחות' });
  await flushed();
  assert.equal(m.state.status, 'up');
  up = false;
  await mon.runCheck(m); await mon.runCheck(m);
  assert.equal(store.list().length, 0, 'לא נפתח אחרי 2 כישלונות');
  await mon.runCheck(m);
  assert.equal(m.state.status, 'down');
  const inc = store.list()[0];
  assert.equal(inc.source, 'monitor');
  assert.equal(inc.title, 'אתר החברה לא זמין');
  await mon.runCheck(m); // עוד כישלון – לא נפתחת תקלה כפולה
  assert.equal(store.list().length, 1);
  up = true;
  await mon.runCheck(m);
  assert.equal(store.get(inc.id).status, 'open');
  await mon.runCheck(m);
  assert.equal(store.get(inc.id).status, 'resolved');
  await flushed();
  assert.equal(transport.sent.length, 2);
  assert.match(transport.sent[0].text, /⚠️ \*תקלה חדשה\*/);
  assert.match(transport.sent[1].text, /✅ \*נפתר\*.*\n.*\n.*משך/);
  // נשמר לדיסק
  assert.equal(new Monitors({ dataDir: dir, notifier }).list()[0].state.status, 'up');
  // מחיקת בדיקה בזמן תקלה – התקלה נסגרת בשקט
  up = false;
  for (let k = 0; k < 3; k++) await mon.runCheck(m);
  const open = store.list({ status: 'active' })[0];
  mon.remove(m.id);
  assert.equal(store.get(open.id).status, 'resolved');
  await flushed();
  assert.equal(transport.sent.length, 3);
});

test('ניטור: אימות כתובות', () => {
  const { dir, notifier } = setup();
  const mon = new Monitors({ dataDir: dir, notifier, checkers: { http: async () => 1, tcp: async () => 1 } });
  assert.equal(mon.add({ name: 'שרת', target: 'srv.example.com:443' }).kind, 'tcp');
  assert.throws(() => mon.add({ name: 'x', target: 'not a url' }), /כתובת/);
  assert.throws(() => mon.add({ name: '', target: 'https://a.com' }), /חסר שם/);
  assert.throws(() => mon.add({ name: 'x', target: 'https://a.com', intervalSec: 2 }), /ערך לא תקין/);
});

test('בדיקות אמיתיות: HTTP ו-TCP מול שרת מקומי', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/err') { res.statusCode = 500; return res.end('boom'); }
    res.end('<h1>שלום, המערכת פעילה</h1>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = { timeoutMs: 3000 };
  try {
    assert.ok(await checkHttp({ ...base, target: `http://127.0.0.1:${port}/` }) >= 0);
    assert.ok(await checkHttp({ ...base, target: `http://127.0.0.1:${port}/`, keyword: 'פעילה' }) >= 0);
    await assert.rejects(checkHttp({ ...base, target: `http://127.0.0.1:${port}/`, keyword: 'לא קיים' }), /לא נמצא/);
    await assert.rejects(checkHttp({ ...base, target: `http://127.0.0.1:${port}/err` }), /500/);
    assert.ok(await checkTcp({ ...base, target: `127.0.0.1:${port}` }) >= 0);
  } finally { srv.close(); }
  await assert.rejects(checkTcp({ ...base, target: `127.0.0.1:${port}` }), /נדחה/);
});

test('מעקב אוטומטי: "עדיין בטיפול" אחרי 3 שעות, לא בלילה, לא שוב מיד', async () => {
  const { notifier, store, transport } = setup();
  const inc = notifier.createIncident({ title: 'תקלה ארוכה' }, { notify: false });
  const noon = new Date('2026-11-29T10:00:00Z');       // 12:00 בישראל
  const night = new Date('2026-11-29T00:30:00Z');      // 02:30 בישראל
  inc.createdAt = new Date(noon - 4 * 3600_000).toISOString();
  assert.equal(notifier.followUps(night), 0);
  assert.equal(notifier.followUps(noon), 1);
  store.get(inc.id).updates[0].at = noon.toISOString(); // השעון המדומה
  assert.equal(notifier.followUps(new Date(noon.getTime() + 3600_000)), 0, 'לא נשלח שוב אחרי שעה');
  assert.equal(notifier.followUps(new Date(noon.getTime() + 3.5 * 3600_000)), 1, 'נשלח שוב אחרי 3 שעות');
  await flushed();
  assert.match(transport.sent[0].text, /עדיין בטיפול/);
  assert.equal(store.get(inc.id).updates[0].auto, true);
  store.updateSettings({ followUpHours: 0 });
  assert.equal(notifier.followUps(new Date(noon.getTime() + 8 * 3600_000)), 0);
});

test('ברוכים הבאים למצטרפים, עם הגבלת תדירות', async () => {
  const { transport } = setup();
  transport.simulateJoin(GROUP);
  transport.simulateJoin(GROUP);
  transport.simulateJoin('other@g.us');
  await flushed();
  assert.equal(transport.sent.length, 1);
  assert.match(transport.sent[0].text, /ברוכים הבאים/);
  assert.match(transport.sent[0].text, /אין פריצות או תקלות פתוחות/);
});

test('מייל: התראה ואחריה מייל "נפתר" על אותו נושא', async () => {
  const { dir, notifier, store, transport } = setup();
  const ing = new EmailIngest({ config: { email: { allowedSenders: ['moked.co.il'] }, emailPublishDetails: false }, dataDir: dir, notifier });
  assert.equal(ing.handle({ subject: 'התראת פריצה - אזור 3 מחסן', text: 'IP פנימי 10.0.0.5', from: 'x@gmail.com' }).action, 'ignored');
  const a = ing.handle({ subject: '[ALARM] Intrusion zone 4', text: 'IP פנימי 10.0.0.5', from: 'alerts@moked.co.il' });
  assert.equal(a.action, 'created');
  assert.equal(a.incident.type, 'break_in');
  assert.equal(a.incident.source, 'email');
  assert.doesNotMatch(a.incident.details, /10\.0\.0\.5/, 'גוף המייל לא מתפרסם כברירת מחדל');
  const b = ing.handle({ subject: '[OK] Intrusion zone 4', text: '', from: 'alerts@moked.co.il' });
  assert.equal(b.action, 'updated');
  assert.equal(store.get(a.incident.id).status, 'resolved');
  await flushed();
  assert.equal(transport.sent.length, 2);
  // כללים מותאמים
  fs.writeFileSync(path.join(dir, 'email-rules.json'), JSON.stringify([
    { match: 'newsletter', action: 'ignore' },
    { match: 'סניף חיפה', location: 'חיפה', severity: 'critical' },
  ]));
  assert.equal(ing.handle({ subject: 'Monthly newsletter', from: 'a@moked.co.il' }).action, 'ignored');
  const c = ing.handle({ subject: 'תקלה בסניף חיפה', from: 'a@moked.co.il' });
  assert.equal(c.incident.location, 'חיפה');
  assert.equal(c.incident.severity, 'critical');
});

test('מייל: סיווג ושולחים מורשים', () => {
  assert.equal(classify({ subject: 'Monitor is DOWN: My Site' }).externalId, classify({ subject: 'Monitor is UP: My Site' }).externalId);
  assert.equal(classify({ subject: 'Monitor is UP: My Site' }).status, 'resolved');
  assert.equal(classify({ subject: 'Problem: Disk full on srv1' }).externalId, classify({ subject: 'Resolved: Disk full on srv1' }).externalId);
  assert.equal(classify({ subject: 'תקלה: שרת המיילים נפל' }).externalId, classify({ subject: 'נפתר: שרת המיילים נפל' }).externalId);
  assert.equal(classify({ subject: 'Scheduled maintenance Sunday' }).type, 'maintenance');
  assert.equal(classify({ subject: 'נפילה [#id:T-55]' }).externalId, 'email-t-55');
  assert.ok(senderAllowed('a@sub.moked.co.il', ['moked.co.il']));
  assert.ok(!senderAllowed('a@evilmoked.co.il', ['moked.co.il']));
  assert.ok(senderAllowed('boss@x.com', ['boss@x.com']));
  assert.ok(senderAllowed('anyone@x.com', []));
});
