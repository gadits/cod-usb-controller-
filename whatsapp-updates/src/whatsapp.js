'use strict';
const { EventEmitter } = require('events');
const path = require('path');

// מצבים: starting | qr | authenticated | ready | disconnected | error
class BaseTransport extends EventEmitter {
  constructor() { super(); this.status = 'starting'; this.qr = null; this.me = null; this.error = null; }
  setStatus(status, extra = {}) { Object.assign(this, { status, ...extra }); this.emit('status', this.status); }
  isReady() { return this.status === 'ready'; }
}

// מצב בדיקה: מדפיס הודעות למסוף במקום לשלוח
class ConsoleTransport extends BaseTransport {
  constructor() { super(); this.sent = []; }
  async start() { setTimeout(() => this.setStatus('ready', { me: 'console' }), 50); }
  async listGroups() {
    return [
      { id: '120363000000000001@g.us', name: 'עדכוני פריצות ותקלות (בדיקה)', participants: 42 },
      { id: '120363000000000002@g.us', name: 'קבוצת צוות (בדיקה)', participants: 5 },
    ];
  }
  async send(chatId, text) {
    this.sent.push({ chatId, text });
    console.log(`\n──── ✉️  אל ${chatId} ────\n${text}\n────────────────────────`);
  }
  simulateJoin(chatId) { this.emit('join', { chatId }); }
  // לבדיקות: הדמיית הודעה נכנסת בקבוצה
  simulateIncoming(chatId, body) {
    this.emit('message', { chatId, body, reply: (t) => this.send(chatId, t) });
  }
  async stop() {}
}

// חיבור אמיתי לוואטסאפ דרך whatsapp-web.js (מכשיר מקושר, כמו וואטסאפ ווב)
class WhatsAppWebTransport extends BaseTransport {
  constructor({ dataDir, chromePath }) { super(); this.dataDir = dataDir; this.chromePath = chromePath; }

  async start() {
    const { Client, LocalAuth } = require('whatsapp-web.js');
    const qrcodeTerminal = require('qrcode-terminal');
    const QRCode = require('qrcode');

    this.client = new Client({
      authStrategy: new LocalAuth({ dataPath: path.join(this.dataDir, 'wa-session') }),
      puppeteer: {
        headless: true,
        executablePath: this.chromePath,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      },
    });

    this.client.on('qr', async (qr) => {
      console.log('[whatsapp] סרקו את הקוד: וואטסאפ ← מכשירים מקושרים ← קישור מכשיר');
      qrcodeTerminal.generate(qr, { small: true });
      const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 280 });
      this.setStatus('qr', { qr: dataUrl });
    });
    this.client.on('authenticated', () => this.setStatus('authenticated', { qr: null }));
    this.client.on('auth_failure', (m) => this.setStatus('error', { error: `אימות נכשל: ${m}` }));
    this.client.on('ready', () => {
      const me = this.client.info?.wid?.user || null;
      console.log(`[whatsapp] מחובר (${me})`);
      this.setStatus('ready', { qr: null, me, error: null });
    });
    this.client.on('disconnected', (reason) => {
      console.warn('[whatsapp] התנתק:', reason);
      this.setStatus('disconnected', { error: String(reason) });
      setTimeout(() => this.init(), 10_000);
    });
    this.client.on('group_join', (n) => this.emit('join', { chatId: n.chatId || n.id?.remote }));
    this.client.on('message', (msg) => {
      if (!msg.from.endsWith('@g.us')) return; // רק הודעות בקבוצות
      this.emit('message', { chatId: msg.from, body: msg.body || '', reply: (t) => msg.reply(t) });
    });

    this.init();
  }

  // הפעלה עם ניסיון חוזר כל 30 שניות אם נכשל (למשל אין אינטרנט)
  init() {
    this.client.initialize().catch((e) => {
      console.error('[whatsapp] שגיאה בהפעלה, ניסיון נוסף בעוד 30 שניות:', e.message);
      this.setStatus('error', { error: e.message });
      setTimeout(() => this.init(), 30_000);
    });
  }

  async listGroups() {
    if (!this.isReady()) return [];
    const chats = await this.client.getChats();
    return chats.filter(c => c.isGroup).map(c => ({
      id: c.id._serialized, name: c.name, participants: c.participants?.length ?? null,
    }));
  }

  async send(chatId, text) { await this.client.sendMessage(chatId, text); }

  async logout() { if (this.client) await this.client.logout(); }
  async stop() { if (this.client) await this.client.destroy().catch(() => {}); }
}

function createTransport(config) {
  return config.whatsappMode === 'console'
    ? new ConsoleTransport()
    : new WhatsAppWebTransport({ dataDir: config.dataDir, chromePath: config.chromePath });
}

module.exports = { createTransport, ConsoleTransport };
