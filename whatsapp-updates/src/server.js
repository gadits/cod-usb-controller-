'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function createServer({ notifier, store, transport, config, monitors, email }) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  app.get('/healthz', (req, res) => res.json({ ok: true, whatsapp: transport.status, outbox: store.outbox.length }));

  // ---- Webhook למערכות חיצוניות (מוקד, ניטור, טופס) – מאומת עם API_KEY ----
  app.post('/api/hooks/incidents', (req, res) => {
    if (!config.apiKey) return res.status(503).json({ error: 'API_KEY לא הוגדר בשרת' });
    const key = req.get('x-api-key') || req.query.key;
    if (!key || !safeEqual(key, config.apiKey)) return res.status(401).json({ error: 'מפתח שגוי' });
    res.status(201).json(notifier.upsertFromHook(req.body || {}));
  });

  // ---- כל השאר: פאנל ניהול מוגן בסיסמה ----
  app.use((req, res, next) => {
    const [scheme, encoded] = (req.get('authorization') || '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
      if (safeEqual(user, config.adminUser) && safeEqual(rest.join(':'), config.adminPassword)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="WhatsApp Updates", charset="UTF-8"').status(401).send('נדרשת התחברות');
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/api/state', (req, res) => res.json({
    whatsapp: { status: transport.status, qr: transport.qr, me: transport.me, error: transport.error, mode: config.whatsappMode },
    settings: store.settings,
    outbox: store.outbox.length,
    lastError: notifier.lastError,
    brandName: config.brandName,
    hooksEnabled: Boolean(config.apiKey),
    email: email ? email.info() : { enabled: false },
  }));

  // ---- ניטור אוטומטי ----
  app.get('/api/monitors', (req, res) => res.json(monitors.list()));
  app.post('/api/monitors', (req, res) => res.status(201).json(monitors.add(req.body || {})));
  app.put('/api/monitors/:id', (req, res) => res.json(monitors.update(req.params.id, req.body || {})));
  app.post('/api/monitors/:id/check', async (req, res) => {
    const m = monitors.get(req.params.id);
    if (!m) return res.status(404).json({ error: 'המוניטור לא נמצא' });
    await monitors.runCheck(m);
    res.json(m);
  });
  app.delete('/api/monitors/:id', (req, res) => { monitors.remove(req.params.id); res.status(204).end(); });

  app.get('/api/groups', async (req, res) => res.json(await transport.listGroups()));
  app.put('/api/settings', (req, res) => res.json(store.updateSettings(req.body || {})));

  app.get('/api/incidents', (req, res) => res.json(store.list({ status: req.query.status })));
  app.post('/api/incidents', (req, res) => {
    const { notify = true, ...input } = req.body || {};
    res.status(201).json(notifier.createIncident(input, { notify }));
  });
  app.post('/api/incidents/:id/updates', (req, res) => {
    const { notify = true, ...input } = req.body || {};
    res.json(notifier.updateIncident(req.params.id, input, { notify }));
  });
  app.delete('/api/incidents/:id', (req, res) => { store.remove(req.params.id); res.status(204).end(); });

  app.get('/api/summary/preview', (req, res) => res.json({ text: notifier.summaryText() }));
  app.post('/api/summary/send', (req, res) => res.json(notifier.sendSummary()));
  app.post('/api/broadcast', (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'הודעה ריקה' });
    res.json({ groups: notifier.broadcast(text) });
  });
  app.post('/api/whatsapp/logout', async (req, res) => {
    if (transport.logout) await transport.logout();
    res.json({ ok: true });
  });

  // טיפול בשגיאות
  app.use((err, req, res, next) => {
    if (!err.status || err.status >= 500) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'שגיאת שרת' });
  });

  return app;
}

module.exports = { createServer };
