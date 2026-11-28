'use strict';
// הלב של המערכת: מקבל אירועים, מנסח הודעות, שולח לקבוצות, ומריץ את הסיכום היומי.

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class Notifier {
  constructor({ store, transport, format, config }) {
    Object.assign(this, { store, transport, format, config });
    this.flushing = false;
    this.lastError = null;
    transport.on('status', (s) => { if (s === 'ready') this.flush(); });
    transport.on('message', (m) => this.onGroupMessage(m).catch(e => console.error('[commands]', e)));
    transport.on('join', (j) => this.onGroupJoin(j));
    this.lastWelcome = new Map();
  }

  // ---- שליחה ----
  broadcast(text) {
    const groups = this.store.settings.groupIds;
    if (!groups.length) {
      console.warn('[notifier] לא נבחרה קבוצה – ההודעה לא נשלחה. בחרו קבוצה בפאנל.');
      return 0;
    }
    for (const chatId of groups) this.store.enqueue({ chatId, text, queuedAt: new Date().toISOString() });
    this.flush();
    return groups.length;
  }

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.store.outbox.length && this.transport.isReady()) {
        const item = this.store.outbox[0];
        try {
          await this.transport.send(item.chatId, item.text);
          this.store.dequeue();
          this.lastError = null;
        } catch (e) {
          this.lastError = e.message;
          console.error('[notifier] שליחה נכשלה, ננסה שוב בעוד 30 שניות:', e.message);
          setTimeout(() => this.flush(), 30_000);
          break;
        }
        if (this.store.outbox.length) await sleep(this.config.sendDelayMs);
      }
    } finally {
      this.flushing = false;
    }
  }

  // ---- פעולות על אירועים ----
  createIncident(input, { source = 'panel', notify = true } = {}) {
    const incident = this.store.create(input, source);
    if (notify) this.broadcast(this.format.newIncident(incident));
    return incident;
  }

  updateIncident(id, input, { notify = true } = {}) {
    if (notify === false) return this.store.addUpdate(id, input).incident;
    const { incident, update } = this.store.addUpdate(id, input);
    if (notify) this.broadcast(this.format.incidentUpdate(incident, update));
    return incident;
  }

  // מקור אוטומטי (webhook / ניטור / מייל): פותח אירוע חדש או מעדכן אירוע פתוח לפי externalId
  upsertFromHook(body, source = 'api') {
    const notify = body.notify !== false;
    if (body.externalId) {
      const existing = this.store.findActiveByExternalId(body.externalId);
      if (existing) {
        return { action: 'updated', incident: this.updateIncident(existing.id, { status: body.status, text: body.text ?? body.details }, { notify }) };
      }
      if (body.status === 'resolved') return { action: 'ignored', reason: 'אין אירוע פתוח עם המזהה הזה' };
    }
    return { action: 'created', incident: this.createIncident(body, { source, notify }) };
  }

  // ---- סיכום יומי ----
  summaryText(now = new Date()) {
    return this.format.dailySummary(this.store.list(), now, { sendEmpty: this.store.settings.sendEmptySummary });
  }
  sendSummary(now = new Date()) {
    const text = this.summaryText(now);
    if (!text) return { sent: false, reason: 'אין מה לדווח' };
    return { sent: true, groups: this.broadcast(text) };
  }

  startScheduler() {
    const tick = () => {
      const s = this.store.settings;
      if (!s.dailySummaryEnabled) return;
      const p = this.format.parts(new Date());
      const today = `${p.year}-${p.month}-${p.day}`;
      const nowHM = `${p.hour}:${p.minute}`;
      // שולח פעם אחת ביום, ברגע שהגענו לשעה (גם אם השרת עלה קצת אחרי)
      if (nowHM >= s.dailySummaryTime && s.lastSummaryDate !== today) {
        this.store.updateSettings({ lastSummaryDate: today });
        const r = this.sendSummary();
        console.log(`[scheduler] סיכום יומי ${today}:`, r.sent ? 'נשלח' : r.reason);
      }
      this.followUps();
    };
    // בהפעלה ראשונה אחרי שעת הסיכום – לא שולחים סיכום "באיחור" של היום
    if (!this.store.settings.lastSummaryDate) {
      const p = this.format.parts(new Date());
      if (`${p.hour}:${p.minute}` >= this.store.settings.dailySummaryTime) {
        this.store.updateSettings({ lastSummaryDate: `${p.year}-${p.month}-${p.day}` });
      }
    }
    this.timer = setInterval(tick, 30_000);
    tick();
  }
  stopScheduler() { clearInterval(this.timer); }

  // ---- מעקב אוטומטי: "עדיין בטיפול" לאירועים ארוכים (לא בלילה) ----
  followUps(now = new Date()) {
    const hours = this.store.settings.followUpHours;
    if (!hours) return 0;
    const hour = Number(this.format.parts(now).hour);
    if (hour >= 22 || hour < 7) return 0;
    let sent = 0;
    for (const inc of this.store.list({ status: 'active' })) {
      if (inc.type === 'notice' || inc.type === 'maintenance') continue;
      const lastActivity = inc.updates.length ? inc.updates.at(-1).at : inc.createdAt;
      if (now - new Date(lastActivity) < hours * 3600_000) continue;
      this.updateIncident(inc.id, { text: 'עדיין בטיפול. נעדכן כאן ברגע שייפתר.', auto: true });
      sent++;
    }
    return sent;
  }

  // ---- הודעת ברוכים הבאים למצטרפים חדשים (לכל היותר פעם ב-10 דקות לקבוצה) ----
  onGroupJoin({ chatId }) {
    const s = this.store.settings;
    if (!s.welcomeEnabled || !s.groupIds.includes(chatId)) return;
    const last = this.lastWelcome.get(chatId) || 0;
    if (Date.now() - last < 10 * 60_000) return;
    this.lastWelcome.set(chatId, Date.now());
    const text = `👋 ברוכים הבאים!\n\n${this.format.helpReply()}\n\n${this.format.statusReply(this.store.list())}`;
    this.store.enqueue({ chatId, text, queuedAt: new Date().toISOString() });
    this.flush();
  }

  // ---- פקודות בקבוצה ----
  async onGroupMessage({ chatId, body, reply }) {
    const s = this.store.settings;
    if (!s.groupCommandsEnabled || !s.groupIds.includes(chatId)) return;
    const cmd = body.trim().replace(/^[!/]/, '').toLowerCase();
    if (['סטטוס', 'status', 'מצב'].includes(cmd)) await reply(this.format.statusReply(this.store.list()));
    else if (['עזרה', 'help'].includes(cmd)) await reply(this.format.helpReply());
  }
}

module.exports = { Notifier };
