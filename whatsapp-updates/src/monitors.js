'use strict';
// ניטור אוטומטי: בודק אתרים ושרתים כל כמה שניות, פותח תקלה כשמשהו נופל וסוגר כשהוא חוזר.
const net = require('net');
const path = require('path');
const { JsonFile, ValidationError, NotFoundError, SEVERITIES } = require('./store');

const DEFAULTS = { intervalSec: 60, failThreshold: 3, recoverThreshold: 2, timeoutMs: 10_000 };

async function checkHttp(m) {
  const started = Date.now();
  const res = await fetch(m.target, {
    method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(m.timeoutMs),
    headers: { 'User-Agent': 'Mozilla/5.0 (status-monitor)' },
  });
  const latencyMs = Date.now() - started;
  if (res.status >= 400) throw new Error(`השרת החזיר שגיאה ${res.status}`);
  if (m.keyword) {
    const body = await res.text();
    if (!body.includes(m.keyword)) throw new Error(`הטקסט "${m.keyword}" לא נמצא בדף`);
  } else {
    await res.body?.cancel();
  }
  return latencyMs;
}

function checkTcp(m) {
  const [host, portStr] = m.target.split(/:(?=\d+$)/);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port: Number(portStr), timeout: m.timeoutMs });
    sock.once('connect', () => { sock.destroy(); resolve(Date.now() - started); });
    sock.once('timeout', () => { sock.destroy(); reject(new Error('אין תגובה (timeout)')); });
    sock.once('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? 'החיבור נדחה' : e.code === 'ENOTFOUND' ? 'הכתובת לא נמצאה' : e.message)));
  });
}

function friendlyError(e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'אין תגובה (timeout)';
  const code = e.cause?.code;
  if (code === 'ENOTFOUND') return 'הכתובת לא נמצאה (DNS)';
  if (code === 'ECONNREFUSED') return 'החיבור נדחה';
  if (code && /CERT|SSL|TLS/.test(code)) return `בעיית תעודת אבטחה (${code})`;
  return e.message;
}

class Monitors {
  constructor({ dataDir, notifier, checkers }) {
    this.file = new JsonFile(path.join(dataDir, 'monitors.json'), { nextId: 1, monitors: [] });
    this.notifier = notifier;
    this.checkers = checkers || { http: checkHttp, tcp: checkTcp };
    this.running = new Set();
  }

  list() { return this.file.data.monitors; }
  get(id) { return this.list().find(m => m.id === Number(id)); }

  validate(input, existing = {}) {
    const out = { ...existing };
    if (input.name !== undefined) out.name = String(input.name).trim();
    if (input.target !== undefined) out.target = String(input.target).trim();
    if (!out.name) throw new ValidationError('חסר שם');
    if (!out.target) throw new ValidationError('חסרה כתובת');
    if (/^https?:\/\//i.test(out.target)) {
      out.kind = 'http';
      try { new URL(out.target); } catch { throw new ValidationError('כתובת אתר לא תקינה'); }
    } else if (/^[\w.-]+:\d{1,5}$/.test(out.target)) {
      out.kind = 'tcp';
    } else {
      throw new ValidationError('כתובת: אתר שמתחיל ב-https:// או שרת בפורמט host:port');
    }
    for (const k of ['location', 'keyword']) if (input[k] !== undefined) out[k] = String(input[k]).trim();
    if (input.severity !== undefined) out.severity = SEVERITIES.includes(input.severity) ? input.severity : 'high';
    for (const [k, min, max] of [['intervalSec', 15, 86400], ['failThreshold', 1, 20], ['recoverThreshold', 1, 20]]) {
      if (input[k] !== undefined && input[k] !== '') {
        const n = Number(input[k]);
        if (!Number.isFinite(n) || n < min || n > max) throw new ValidationError(`ערך לא תקין: ${k}`);
        out[k] = Math.round(n);
      }
    }
    if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
    return out;
  }

  add(input) {
    const m = {
      ...DEFAULTS, severity: 'high', location: '', keyword: '', enabled: true,
      ...this.validate(input),
    };
    m.id = this.file.data.nextId++;
    m.state = { status: 'unknown', fails: 0, oks: 0, lastCheck: null, lastError: null, latencyMs: null, since: null };
    this.list().push(m);
    this.file.save();
    this.runCheck(m); // בדיקה ראשונה מיד
    return m;
  }

  update(id, input) {
    const m = this.get(id);
    if (!m) throw new NotFoundError('המוניטור לא נמצא');
    Object.assign(m, this.validate(input, m));
    this.file.save();
    return m;
  }

  remove(id) {
    const list = this.list();
    const idx = list.findIndex(m => m.id === Number(id));
    if (idx === -1) throw new NotFoundError('המוניטור לא נמצא');
    // תקלה פתוחה של בדיקה שנמחקה נסגרת בשקט (בלי הודעה לקבוצה), כדי שלא תישאר פתוחה לנצח
    const open = this.notifier.store.findActiveByExternalId(this.externalId(list[idx]));
    if (open) this.notifier.updateIncident(open.id, { status: 'resolved', text: 'הבדיקה הוסרה' }, { notify: false });
    list.splice(idx, 1);
    this.file.save();
  }

  externalId(m) { return `monitor-${m.id}`; }

  async runCheck(m) {
    if (this.running.has(m.id)) return;
    this.running.add(m.id);
    const s = m.state;
    try {
      let ok, error = null, latency = null;
      try { latency = await this.checkers[m.kind](m); ok = true; } catch (e) { ok = false; error = friendlyError(e); }
      s.lastCheck = new Date().toISOString();
      s.latencyMs = latency;
      if (ok) {
        s.oks++; s.fails = 0; s.lastError = null;
        if (s.status !== 'up' && (s.status === 'unknown' || s.oks >= m.recoverThreshold)) {
          const wasDown = s.status === 'down';
          s.status = 'up'; s.since = s.lastCheck;
          if (wasDown) {
            this.notifier.upsertFromHook({
              externalId: this.externalId(m), status: 'resolved', text: 'חזר לפעול (זוהה אוטומטית)',
            }, 'monitor');
          }
        }
      } else {
        s.fails++; s.oks = 0; s.lastError = error;
        if (s.status !== 'down' && s.fails >= m.failThreshold) {
          s.status = 'down'; s.since = s.lastCheck;
          this.notifier.upsertFromHook({
            externalId: this.externalId(m), type: 'outage', severity: m.severity,
            title: `${m.name} לא זמין`, location: m.location, details: `זוהה אוטומטית: ${error}. הצוות מטפל.`,
          }, 'monitor');
        }
      }
      this.file.save();
    } finally {
      this.running.delete(m.id);
    }
  }

  tick(now = Date.now()) {
    for (const m of this.list()) {
      if (!m.enabled) continue;
      const last = m.state.lastCheck ? Date.parse(m.state.lastCheck) : 0;
      if (now - last >= m.intervalSec * 1000) this.runCheck(m);
    }
  }
  start() { this.timer = setInterval(() => this.tick(), 5000); this.tick(); }
  stop() { clearInterval(this.timer); }
}

module.exports = { Monitors, checkHttp, checkTcp };
