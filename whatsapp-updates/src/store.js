'use strict';
const fs = require('fs');
const path = require('path');

class JsonFile {
  constructor(file, defaults) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* קובץ חדש */ }
    this.data = { ...structuredClone(defaults), ...data };
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

const TYPES = ['break_in', 'outage', 'maintenance', 'notice'];
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const STATUSES = ['open', 'in_progress', 'resolved'];

class Store {
  constructor(dataDir, defaults) {
    this.incidentsFile = new JsonFile(path.join(dataDir, 'incidents.json'), { nextId: 1, incidents: [] });
    this.settingsFile = new JsonFile(path.join(dataDir, 'settings.json'), { ...defaults, lastSummaryDate: null });
    this.outboxFile = new JsonFile(path.join(dataDir, 'outbox.json'), { items: [] });
  }

  // ---- הגדרות ----
  get settings() { return this.settingsFile.data; }
  updateSettings(patch) {
    const s = this.settingsFile.data;
    if (Array.isArray(patch.groupIds)) s.groupIds = patch.groupIds.map(String);
    if (typeof patch.dailySummaryTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(patch.dailySummaryTime)) s.dailySummaryTime = patch.dailySummaryTime;
    if (patch.followUpHours !== undefined && Number.isFinite(Number(patch.followUpHours)) && Number(patch.followUpHours) >= 0 && Number(patch.followUpHours) <= 48) {
      s.followUpHours = Number(patch.followUpHours);
    }
    for (const k of ['dailySummaryEnabled', 'sendEmptySummary', 'groupCommandsEnabled', 'welcomeEnabled']) {
      if (typeof patch[k] === 'boolean') s[k] = patch[k];
    }
    if (patch.lastSummaryDate !== undefined) s.lastSummaryDate = patch.lastSummaryDate;
    this.settingsFile.save();
    return s;
  }

  // ---- אירועים ----
  list({ status } = {}) {
    let list = this.incidentsFile.data.incidents;
    if (status === 'active') list = list.filter(i => i.status !== 'resolved');
    else if (status) list = list.filter(i => i.status === status);
    return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  get(id) { return this.incidentsFile.data.incidents.find(i => i.id === Number(id)); }
  findActiveByExternalId(externalId) {
    return this.incidentsFile.data.incidents.find(i => i.externalId === String(externalId) && i.status !== 'resolved');
  }

  create(input, source = 'panel') {
    const title = String(input.title || '').trim();
    if (!title) throw new ValidationError('חסרה כותרת');
    const type = TYPES.includes(input.type) ? input.type : 'outage';
    const severity = SEVERITIES.includes(input.severity) ? input.severity : 'medium';
    const status = STATUSES.includes(input.status) && input.status !== 'resolved' ? input.status : 'open';
    const now = new Date().toISOString();
    const d = this.incidentsFile.data;
    const incident = {
      id: d.nextId++,
      type, severity, status, title,
      location: String(input.location || '').trim(),
      details: String(input.details || '').trim(),
      externalId: input.externalId ? String(input.externalId) : null,
      source,
      createdAt: now, updatedAt: now, resolvedAt: null,
      updates: [],
    };
    d.incidents.push(incident);
    this.incidentsFile.save();
    return incident;
  }

  addUpdate(id, { status, text, auto = false }) {
    const inc = this.get(id);
    if (!inc) throw new NotFoundError('האירוע לא נמצא');
    const newStatus = STATUSES.includes(status) ? status : inc.status;
    const note = String(text || '').trim();
    if (newStatus === inc.status && !note) throw new ValidationError('אין מה לעדכן – בחרו סטטוס חדש או כתבו טקסט');
    const now = new Date().toISOString();
    const prevStatus = inc.status;
    inc.status = newStatus;
    inc.updatedAt = now;
    if (newStatus === 'resolved' && prevStatus !== 'resolved') inc.resolvedAt = now;
    if (newStatus !== 'resolved') inc.resolvedAt = null;
    const update = { at: now, prevStatus, status: newStatus, text: note, ...(auto ? { auto: true } : {}) };
    inc.updates.push(update);
    this.incidentsFile.save();
    return { incident: inc, update };
  }

  remove(id) {
    const d = this.incidentsFile.data;
    const idx = d.incidents.findIndex(i => i.id === Number(id));
    if (idx === -1) throw new NotFoundError('האירוע לא נמצא');
    d.incidents.splice(idx, 1);
    this.incidentsFile.save();
  }

  // ---- תור הודעות יוצאות (שורד הפעלה מחדש) ----
  get outbox() { return this.outboxFile.data.items; }
  enqueue(item) { this.outboxFile.data.items.push(item); this.outboxFile.save(); }
  dequeue() { const it = this.outboxFile.data.items.shift(); this.outboxFile.save(); return it; }
}

class ValidationError extends Error { constructor(m) { super(m); this.status = 400; } }
class NotFoundError extends Error { constructor(m) { super(m); this.status = 404; } }

module.exports = { JsonFile, Store, TYPES, SEVERITIES, STATUSES, ValidationError, NotFoundError };
