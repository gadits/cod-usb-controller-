'use strict';
const path = require('path');

// טעינת קובץ .env אם קיים (Node 20.12+)
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* אין .env – משתמשים במשתני סביבה */ }

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);

module.exports = {
  port: Number(env('PORT', 3000)),
  dataDir: path.resolve(env('DATA_DIR', path.join(__dirname, '..', 'data'))),
  timezone: env('TZ_NAME', 'Asia/Jerusalem'),

  // console = הדפסה למסוף בלבד (לבדיקות), whatsapp = חיבור אמיתי
  whatsappMode: env('WHATSAPP_MODE', 'whatsapp'),
  chromePath: env('CHROME_PATH', undefined),

  adminUser: env('ADMIN_USER', 'admin'),
  adminPassword: env('ADMIN_PASSWORD', ''),
  apiKey: env('API_KEY', ''),

  brandName: env('BRAND_NAME', 'מוקד עדכונים'),
  footer: env('MESSAGE_FOOTER', ''),

  // ברירות מחדל להגדרות (אפשר לשנות מהפאנל)
  defaults: {
    groupIds: env('GROUP_IDS', '').split(',').map(s => s.trim()).filter(Boolean),
    dailySummaryTime: env('DAILY_SUMMARY_TIME', '08:00'),
    dailySummaryEnabled: env('DAILY_SUMMARY_ENABLED', 'true') === 'true',
    sendEmptySummary: env('SEND_EMPTY_SUMMARY', 'true') === 'true',
    groupCommandsEnabled: env('GROUP_COMMANDS_ENABLED', 'true') === 'true',
    welcomeEnabled: env('WELCOME_ENABLED', 'true') === 'true',
    // עדכון אוטומטי "עדיין בטיפול" כשאירוע פתוח יותר מ-X שעות בלי עדכון (0 = כבוי)
    followUpHours: Number(env('FOLLOW_UP_HOURS', 3)),
  },

  // תיבת מייל: כל מייל חדש הופך לדיווח (אזעקות, מוקד, מערכות ניטור)
  email: {
    host: env('IMAP_HOST', ''),
    port: Number(env('IMAP_PORT', 993)),
    secure: env('IMAP_TLS', 'true') === 'true',
    user: env('IMAP_USER', ''),
    password: env('IMAP_PASSWORD', ''),
    mailbox: env('IMAP_MAILBOX', 'INBOX'),
    pollSec: Number(env('EMAIL_POLL_SEC', 60)),
    // רק מיילים מהשולחים/דומיינים האלה (מופרד בפסיק). ריק = כולם
    allowedSenders: env('EMAIL_ALLOWED_SENDERS', '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  },

  // האם לפרסם ללקוחות את גוף המייל (עלול לכלול מידע פנימי). ברירת מחדל: רק הכותרת
  emailPublishDetails: env('EMAIL_PUBLISH_DETAILS', 'false') === 'true',

  // השהיה בין הודעות כדי לא להיראות כספאם
  sendDelayMs: Number(env('SEND_DELAY_MS', 1500)),
};
