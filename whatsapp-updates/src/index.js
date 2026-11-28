'use strict';
const crypto = require('crypto');
const config = require('./config');
const { Store } = require('./store');
const { createFormatter } = require('./messages');
const { createTransport } = require('./whatsapp');
const { Notifier } = require('./notifier');
const { createServer } = require('./server');

if (!config.adminPassword) {
  config.adminPassword = crypto.randomBytes(6).toString('hex');
  console.warn(`[auth] ADMIN_PASSWORD לא הוגדר – סיסמה זמנית להפעלה הזו: ${config.adminPassword}`);
}

const store = new Store(config.dataDir, config.defaults);
const format = createFormatter(config);
const transport = createTransport(config);
const notifier = new Notifier({ store, transport, format, config });
const app = createServer({ notifier, store, transport, config });

transport.start();
notifier.startScheduler();
const server = app.listen(config.port, () => {
  console.log(`[server] פאנל ניהול: http://localhost:${config.port}  (משתמש: ${config.adminUser})`);
  console.log(`[server] מצב וואטסאפ: ${config.whatsappMode}`);
});

const shutdown = async () => {
  notifier.stopScheduler();
  server.close();
  await transport.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
