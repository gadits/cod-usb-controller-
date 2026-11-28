'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { createFormatter } = require('../src/messages');
const { ConsoleTransport } = require('../src/whatsapp');
const { Notifier } = require('../src/notifier');

const GROUP = '120363000000000001@g.us';
function setup(settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'));
  const config = { timezone: 'Asia/Jerusalem', brandName: 'מוקד בדיקה', footer: '', sendDelayMs: 0 };
  const store = new Store(dir, { groupIds: [GROUP], dailySummaryTime: '08:00', dailySummaryEnabled: true, sendEmptySummary: true, groupCommandsEnabled: true, ...settings });
  const transport = new ConsoleTransport();
  transport.send = async (chatId, text) => { transport.sent.push({ chatId, text }); };
  transport.setStatus('ready');
  const format = createFormatter(config);
  const notifier = new Notifier({ store, transport, format, config });
  return { dir, store, transport, notifier, format };
}
const flushed = () => new Promise(r => setTimeout(r, 20));

test('דיווח חדש נשלח לקבוצה', async () => {
  const { notifier, transport } = setup();
  notifier.createIncident({ type: 'break_in', title: 'פריצה למחסן', location: 'חיפה', severity: 'high' });
  await flushed();
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].chatId, GROUP);
  assert.match(transport.sent[0].text, /🚨 \*פריצה חדשה\* \| #1/);
  assert.match(transport.sent[0].text, /חיפה/);
  assert.match(transport.sent[0].text, /גבוהה/);
});

test('עדכון סטטוס ופתרון', async () => {
  const { notifier, transport, store } = setup();
  const inc = notifier.createIncident({ type: 'outage', title: 'אין אינטרנט' });
  notifier.updateIncident(inc.id, { status: 'in_progress', text: 'טכנאי בדרך' });
  notifier.updateIncident(inc.id, { status: 'resolved', text: 'הוחלף ראוטר' });
  await flushed();
  assert.equal(transport.sent.length, 3);
  assert.match(transport.sent[1].text, /🔴 פתוח ← 🟠 בטיפול/);
  assert.match(transport.sent[2].text, /✅ \*נפתר\*/);
  assert.match(transport.sent[2].text, /משך:/);
  assert.equal(store.get(inc.id).status, 'resolved');
  assert.ok(store.get(inc.id).resolvedAt);
});

test('שמירה בלי שליחה, ושגיאה על כותרת חסרה', async () => {
  const { notifier, transport } = setup();
  notifier.createIncident({ title: 'שקט' }, { notify: false });
  assert.throws(() => notifier.createIncident({ title: '  ' }), /חסרה כותרת/);
  await flushed();
  assert.equal(transport.sent.length, 0);
});

test('תור: הודעות מחכות עד שוואטסאפ מחובר ושורדות הפעלה מחדש', async () => {
  const { notifier, transport, dir } = setup();
  transport.setStatus('disconnected');
  notifier.createIncident({ title: 'תקלה בזמן ניתוק' });
  await flushed();
  assert.equal(transport.sent.length, 0);
  const reopened = new Store(dir, {});
  assert.equal(reopened.outbox.length, 1);
  transport.setStatus('ready');
  await flushed();
  assert.equal(transport.sent.length, 1);
});

test('webhook: פתיחה ועדכון לפי externalId', async () => {
  const { notifier, store } = setup();
  const a = notifier.upsertFromHook({ externalId: 'alarm-7', type: 'break_in', title: 'אזעקה באתר 7' });
  assert.equal(a.action, 'created');
  assert.equal(a.incident.source, 'api');
  const b = notifier.upsertFromHook({ externalId: 'alarm-7', status: 'resolved', text: 'אזעקת שווא' });
  assert.equal(b.action, 'updated');
  assert.equal(store.get(a.incident.id).status, 'resolved');
  const c = notifier.upsertFromHook({ externalId: 'alarm-7', status: 'resolved' });
  assert.equal(c.action, 'ignored');
});

test('סיכום יומי', () => {
  const { notifier, store, format } = setup();
  assert.match(notifier.summaryText(), /הכל תקין/);
  notifier.createIncident({ type: 'break_in', title: 'פריצה א' }, { notify: false });
  const b = notifier.createIncident({ type: 'outage', title: 'תקלה ב' }, { notify: false });
  notifier.updateIncident(b.id, { status: 'resolved' }, { notify: false });
  const text = notifier.summaryText();
  assert.match(text, /חדשים ב-24 השעות האחרונות: \*2\* \(🚨 פריצה אחת, ⚠️ תקלה אחת\)/);
  assert.match(text, /נפתרו: \*1\*/);
  assert.match(text, /עדיין פתוחים: \*1\*/);
  assert.match(text, /#1 🚨 פריצה א/);
  // בלי אירועים ובלי sendEmpty – לא שולחים
  assert.equal(format.dailySummary([], new Date(), { sendEmpty: false }), null);
  store.remove(1);
});

test('מתזמן: שולח פעם אחת ביום אחרי השעה', async () => {
  const { notifier, transport, store, format } = setup({ dailySummaryTime: '00:00' });
  store.updateSettings({ lastSummaryDate: '2000-01-01' });
  notifier.startScheduler();
  await flushed();
  notifier.stopScheduler();
  assert.equal(transport.sent.length, 1);
  assert.match(transport.sent[0].text, /סיכום יומי/);
  const p = format.parts(new Date());
  assert.equal(store.settings.lastSummaryDate, `${p.year}-${p.month}-${p.day}`);
  notifier.startScheduler(); await flushed(); notifier.stopScheduler();
  assert.equal(transport.sent.length, 1);
});

test('פקודות בקבוצה: סטטוס ועזרה, רק בקבוצה שנבחרה', async () => {
  const { notifier, transport } = setup();
  notifier.createIncident({ title: 'תקלה פתוחה' }, { notify: false });
  transport.simulateIncoming(GROUP, 'סטטוס');
  transport.simulateIncoming(GROUP, '!עזרה');
  transport.simulateIncoming('other@g.us', 'סטטוס');
  transport.simulateIncoming(GROUP, 'סתם הודעה');
  await flushed();
  assert.equal(transport.sent.length, 2);
  assert.match(transport.sent[0].text, /1 פתוחים/);
  assert.match(transport.sent[1].text, /פקודות/);
});
