'use strict';
// תיבת מייל: כל מייל חדש הופך לדיווח בקבוצה. מתאים למוקד אזעקות, מצלמות/NVR,
// מערכות ניטור (Zabbix, UptimeRobot, PRTG...) – כל מה ששולח התראה במייל.
const fs = require('fs');
const path = require('path');
const { JsonFile } = require('./store');

const BREAK_IN = /פריצ|אזעק|חדיר|intrusion|burglar|break[- ]?in|\balarm\b|breach|tamper|security alert/i;
const MAINTENANCE = /תחזוק|עבודות מתוכננות|maintenance|scheduled/i;
const RESOLVED = /נפתר|תוקן|חזר לפעול|חזרה לפעול|שוחזר|הסתיים|בוטל|resolved|recovered|restored|back online|cleared|\bis up\b|\bup\b(?=\s*[:\]-])|^\s*\[?ok\]?\b|\bok:/i;
const CRITICAL = /critical|קריטי|disaster|emergency|חירום/i;
const HIGH = /\bhigh\b|urgent|דחוף|גבוה|\bdown\b|נפל|לא זמין/i;
const LOW = /\blow\b|info|warning|נמוך|אזהרה/i;

// מילים שמסירים כדי שמייל "תקלה" ומייל "נפתר" על אותו נושא יקבלו אותו מזהה
const STATUS_WORDS = /\b(re|fwd?|aw|problem|resolved|recovered|restored|alert|alarm|down|up|ok|warning|critical|high|info|monitor is|is)\b|השב|העבר|תקלה|נפתר|תוקן|התראה|חזר לפעול|חזרה לפעול|נפל/gi;

function cleanSubject(subject) {
  return String(subject || '')
    .replace(/^\s*((re|fwd?|fw|aw|השב|העבר)\s*:\s*)+/i, '')
    .trim();
}

function threadKey(subject) {
  const explicit = String(subject || '').match(/(?:#id|\[id)[:\s]*([\w.-]+)/i);
  if (explicit) return `email-${explicit[1].toLowerCase()}`;
  const key = cleanSubject(subject)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(STATUS_WORDS, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim().toLowerCase().replace(/\s+/g, ' ');
  return `email-${key || 'general'}`;
}

function senderAllowed(from, allowed) {
  if (!allowed.length) return true;
  const addr = String(from || '').toLowerCase();
  return allowed.some(a => (a.includes('@') ? addr === a : addr.endsWith('@' + a) || addr.endsWith('.' + a)));
}

// mail = { subject, text, from } → פעולה לביצוע (או null להתעלם)
function classify(mail, { rules = [], publishDetails = false } = {}) {
  const subject = cleanSubject(mail.subject);
  const text = String(mail.text || '').replace(/\s+/g, ' ').trim();
  const haystack = `${subject}\n${text.slice(0, 500)}`;
  const externalId = threadKey(mail.subject);

  let type = BREAK_IN.test(haystack) ? 'break_in' : MAINTENANCE.test(subject) ? 'maintenance' : 'outage';
  let action = RESOLVED.test(subject) ? 'resolve' : 'open';
  let severity = CRITICAL.test(subject) ? 'critical' : HIGH.test(subject) || type === 'break_in' ? 'high' : LOW.test(subject) ? 'low' : 'medium';

  for (const r of rules) {
    let re;
    try { re = new RegExp(r.match, 'i'); } catch { continue; }
    if (!re.test(haystack)) continue;
    if (r.action === 'ignore') return null;
    if (r.action) action = r.action;
    if (r.type) type = r.type;
    if (r.severity) severity = r.severity;
    if (r.location) mail.location = r.location;
    break;
  }

  const details = publishDetails && text ? text.slice(0, 400) + (text.length > 400 ? '…' : '') : '';
  if (action === 'resolve') return { externalId, status: 'resolved', text: details || 'חזר לפעול (זוהה אוטומטית)' };
  return {
    externalId, type, severity,
    title: subject.replace(/\[[^\]]*\]\s*/g, '').trim() || 'התראה חדשה',
    location: mail.location || '',
    details: details || 'זוהה אוטומטית. הצוות מטפל.',
  };
}

class EmailIngest {
  constructor({ config, dataDir, notifier }) {
    this.cfg = config.email;
    this.publishDetails = config.emailPublishDetails;
    this.notifier = notifier;
    this.rulesFile = path.join(dataDir, 'email-rules.json');
    this.state = new JsonFile(path.join(dataDir, 'email-state.json'), { since: null, processed: 0 });
    this.status = { enabled: Boolean(this.cfg.host && this.cfg.user), lastPoll: null, lastError: null };
  }

  rules() {
    try { return JSON.parse(fs.readFileSync(this.rulesFile, 'utf8')); } catch { return []; }
  }

  // מטפל במייל אחד שכבר פוענח
  handle(mail) {
    if (!senderAllowed(mail.from, this.cfg.allowedSenders)) return { action: 'ignored', reason: 'שולח לא מורשה' };
    const action = classify(mail, { rules: this.rules(), publishDetails: this.publishDetails });
    if (!action) return { action: 'ignored', reason: 'כלל התעלמות' };
    const r = this.notifier.upsertFromHook(action, 'email');
    this.state.data.processed++;
    this.state.save();
    return r;
  }

  async poll() {
    const { ImapFlow } = require('imapflow');
    const { simpleParser } = require('mailparser');
    if (!this.state.data.since) { this.state.data.since = new Date().toISOString(); this.state.save(); }
    const since = new Date(this.state.data.since);
    const client = new ImapFlow({
      host: this.cfg.host, port: this.cfg.port, secure: this.cfg.secure,
      auth: { user: this.cfg.user, pass: this.cfg.password }, logger: false,
    });
    await client.connect();
    const lock = await client.getMailboxLock(this.cfg.mailbox);
    try {
      const uids = (await client.search({ seen: false, since }, { uid: true })) || [];
      for (const uid of uids) {
        const msg = await client.fetchOne(uid, { source: true, internalDate: true }, { uid: true });
        if (!msg) continue;
        if (msg.internalDate && msg.internalDate < since) continue; // מיילים ישנים מלפני ההפעלה
        const parsed = await simpleParser(msg.source);
        const r = this.handle({ subject: parsed.subject, text: parsed.text, from: parsed.from?.value?.[0]?.address });
        console.log(`[email] "${parsed.subject}" →`, r.action);
        await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
      await client.logout().catch(() => {});
    }
  }

  start() {
    if (!this.status.enabled) return;
    const run = async () => {
      try { await this.poll(); this.status.lastError = null; } catch (e) {
        this.status.lastError = e.message;
        console.error('[email] שגיאה:', e.message);
      }
      this.status.lastPoll = new Date().toISOString();
    };
    run();
    this.timer = setInterval(run, Math.max(15, this.cfg.pollSec) * 1000);
  }
  stop() { clearInterval(this.timer); }
  info() { return { ...this.status, processed: this.state.data.processed, mailbox: this.status.enabled ? `${this.cfg.user}@${this.cfg.host}` : null }; }
}

module.exports = { EmailIngest, classify, threadKey, senderAllowed };
