'use strict';
// כל נוסחי ההודעות לקבוצה. אפשר לשנות כאן טקסטים ואימוג'ים.

const TYPE = {
  break_in:    { label: 'פריצה',          icon: '🚨', fresh: 'חדשה' },
  outage:      { label: 'תקלה',           icon: '⚠️', fresh: 'חדשה' },
  maintenance: { label: 'עבודות תחזוקה',  icon: '🛠️', fresh: 'מתוכננות' },
  notice:      { label: 'הודעה',          icon: '📢', fresh: 'חדשה' },
};
const SEVERITY = {
  low:      'נמוכה',
  medium:   'בינונית',
  high:     'גבוהה',
  critical: 'קריטית ‼️',
};
const STATUS = {
  open:        '🔴 פתוח',
  in_progress: '🟠 בטיפול',
  resolved:    '🟢 נפתר',
};
const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

function createFormatter({ timezone, brandName, footer }) {
  const parts = (date) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
    }).formatToParts(new Date(date)).map(x => [x.type, x.value]));
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    return { ...p, wd };
  };
  const time = (d) => { const p = parts(d); return `${p.hour}:${p.minute}`; };
  const dateShort = (d) => { const p = parts(d); return `${p.day}/${p.month}`; };
  const dateTime = (d) => `${dateShort(d)} ${time(d)}`;

  const duration = (from, to) => {
    const mins = Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));
    const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
    const out = [];
    if (d) out.push(`${d} ימים`);
    if (h) out.push(`${h} שעות`);
    if (m || !out.length) out.push(`${m} דקות`);
    return out.join(' ו-');
  };

  const count = (n, one, many) => (n === 1 ? `${one} אחת` : `${n} ${many}`);
  const withFooter = (text) => (footer ? `${text}\n\n${footer}` : text);
  const typeOf = (i) => TYPE[i.type] || TYPE.outage;
  const head = (i) => `#${i.id} – ${i.title}`;

  function newIncident(i) {
    const t = typeOf(i);
    const lines = [
      `${t.icon} *${t.label} ${t.fresh}* | #${i.id}`,
      `*${i.title}*`,
    ];
    if (i.location) lines.push(`📍 אזור: ${i.location}`);
    if (i.type !== 'notice') lines.push(`⚡ חומרה: ${SEVERITY[i.severity] || i.severity}`);
    if (i.details) lines.push(`📝 ${i.details}`);
    lines.push(`🕒 ${dateTime(i.createdAt)}`);
    lines.push(`סטטוס: ${STATUS[i.status]}`);
    return withFooter(lines.join('\n'));
  }

  function incidentUpdate(i, u) {
    if (u.status === 'resolved' && u.prevStatus !== 'resolved') {
      const lines = [`✅ *נפתר* | ${head(i)}`];
      if (i.location) lines.push(`📍 אזור: ${i.location}`);
      lines.push(`⏱️ משך: ${duration(i.createdAt, u.at)}`);
      if (u.text) lines.push(`📝 ${u.text}`);
      return withFooter(lines.join('\n'));
    }
    const lines = [`🔄 *עדכון* | ${head(i)}`];
    if (u.status !== u.prevStatus) lines.push(`סטטוס: ${STATUS[u.prevStatus]} ← ${STATUS[u.status]}`);
    else lines.push(`סטטוס: ${STATUS[u.status]}`);
    if (u.text) lines.push(`📝 ${u.text}`);
    lines.push(`🕒 ${time(u.at)}`);
    return withFooter(lines.join('\n'));
  }

  const bullet = (i, withStatus = true) => {
    const t = typeOf(i);
    let s = `• #${i.id} ${t.icon} ${i.title}`;
    if (i.location) s += ` (${i.location})`;
    if (withStatus) s += ` – ${STATUS[i.status]}`;
    return s;
  };

  // incidents = כל האירועים, now = זמן הסיכום. מחזיר null אם אין מה לשלוח ו-sendEmpty=false
  function dailySummary(incidents, now = new Date(), { sendEmpty = true } = {}) {
    const since = new Date(new Date(now) - 24 * 3600 * 1000).toISOString();
    const opened = incidents.filter(i => i.createdAt >= since);
    const resolved = incidents.filter(i => i.resolvedAt && i.resolvedAt >= since);
    const active = incidents.filter(i => i.status !== 'resolved');
    const p = parts(now);

    const lines = [
      `📋 *סיכום יומי – ${brandName}*`,
      `יום ${DAYS[p.wd]}, ${p.day}/${p.month}/${p.year}`,
      '━━━━━━━━━━━━',
    ];
    if (!opened.length && !resolved.length && !active.length) {
      if (!sendEmpty) return null;
      lines.push('✅ אין פריצות או תקלות פתוחות. הכל תקין!');
      return withFooter(lines.join('\n'));
    }
    const breakIns = opened.filter(i => i.type === 'break_in').length;
    const outages = opened.filter(i => i.type === 'outage').length;
    lines.push(`🆕 חדשים ב-24 השעות האחרונות: *${opened.length}*` +
      (breakIns || outages ? ` (🚨 ${count(breakIns, 'פריצה', 'פריצות')}, ⚠️ ${count(outages, 'תקלה', 'תקלות')})` : ''));
    lines.push(`✅ נפתרו: *${resolved.length}*`);
    lines.push(`🔴 עדיין פתוחים: *${active.length}*`);

    if (active.length) {
      lines.push('', '*פתוחים כרגע:*', ...active.sort((a, b) => a.id - b.id).map(i => bullet(i)));
    }
    if (resolved.length) {
      lines.push('', '*נפתרו:*', ...resolved.sort((a, b) => a.id - b.id).map(i => bullet(i, false)));
    }
    return withFooter(lines.join('\n'));
  }

  function statusReply(incidents) {
    const active = incidents.filter(i => i.status !== 'resolved').sort((a, b) => a.id - b.id);
    if (!active.length) return '✅ כרגע אין פריצות או תקלות פתוחות.';
    return [`📊 *מצב נוכחי – ${active.length} פתוחים:*`, ...active.map(i => bullet(i))].join('\n');
  }

  const helpReply = () => [
    `🤖 *${brandName}*`,
    'בקבוצה הזו מתפרסמים עדכונים אוטומטיים על פריצות ותקלות, וסיכום יומי.',
    '',
    'פקודות:',
    '• *סטטוס* – מה פתוח כרגע',
    '• *עזרה* – ההודעה הזו',
  ].join('\n');

  return { newIncident, incidentUpdate, dailySummary, statusReply, helpReply, parts, dateTime };
}

module.exports = { createFormatter, TYPE, SEVERITY, STATUS };
