import { Client } from 'pg';
import webpush from 'web-push';

/* Runs on GitHub Actions. Each run looks at the next events for every subscribed
   device, sleeps until the exact minute, and sends. Prayer times are computed here
   from the device's city coordinates, not from the phone. */

const VAPID_PUBLIC = process.env.VAPID_PUBLIC;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:drmito2001@gmail.com';
const WINDOW_MIN = Number(process.env.WINDOW_MIN || 45);

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

const PRAYERS = [['Fajr', 'الفجر'], ['Dhuhr', 'الظهر'], ['Asr', 'العصر'], ['Maghrib', 'المغرب'], ['Isha', 'العشاء']];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');

async function db() {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  return c;
}

function partsInTZ(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour % 24, mm: +p.minute };
}

/* prayer times for a given local date, cached per device/city in the database */
async function prayerTimes(c, rec, dateObj) {
  const { y, m, d } = dateObj;
  const dateStr = `${y}-${pad(m)}-${pad(d)}`;
  const key = `${rec.lat},${rec.lng},${rec.method},${dateStr}`;
  const hit = await c.query('select times from nizami.prayer_cache where k=$1', [key]);
  if (hit.rowCount) return { dateStr, times: hit.rows[0].times };

  const url = `https://api.aladhan.com/v1/timings/${pad(d)}-${pad(m)}-${y}?latitude=${rec.lat}&longitude=${rec.lng}&method=${rec.method}&timezonestring=${encodeURIComponent(rec.tz)}`;
  const r = await fetch(url);
  if (!r.ok) return null;
  const j = await r.json();
  const t = j?.data?.timings;
  if (!t) return null;
  const times = {};
  for (const [k] of PRAYERS) {
    const v = String(t[k] || '').slice(0, 5);
    if (/^\d{2}:\d{2}$/.test(v)) times[k] = v;
  }
  await c.query('insert into nizami.prayer_cache (k, times, at) values ($1,$2,now()) on conflict (k) do update set times=excluded.times, at=now()', [key, times]);
  return { dateStr, times };
}

/* every candidate event for one device, as {key, at(ms), title, body, tag} */
async function eventsFor(c, sub, now) {
  const out = [];
  const rec = sub;
  const tz = rec.tz || 'Asia/Riyadh';
  const today = partsInTZ(now, tz);
  const tomorrow = partsInTZ(new Date(now.getTime() + 86400000), tz);

  for (const dayParts of [today, tomorrow]) {
    const pt = await prayerTimes(c, rec, dayParts);
    if (!pt) continue;
    for (const [k, ar] of PRAYERS) {
      const v = pt.times[k];
      if (!v) continue;
      const at = new Date(`${pt.dateStr}T${v}:00`).getTime() - tzOffsetMs(pt.dateStr, v, tz);
      out.push({
        key: `p:${sub.id}:${pt.dateStr}:${k}`,
        at,
        title: `حان وقت ${ar}`,
        body: `${v} · ${rec.city || 'الرياض'}`,
        tag: `prayer-${pt.dateStr}-${k}`,
      });
    }
  }

  const ms = await c.query('select id, title, at, place from nizami.meetings');
  for (const m of ms.rows) {
    const at = new Date(m.at).getTime();
    for (const [label, mins] of [['6h', 360], ['45m', 45]]) {
      out.push({
        key: `m:${sub.id}:${m.id}:${label}`,
        at: at - mins * 60000,
        title: label === '6h' ? 'اجتماع بعد ٦ ساعات' : 'اجتماع بعد ٤٥ دقيقة',
        body: `${m.title} · ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at))}${m.place ? ' · ' + m.place : ''}`,
        tag: `meeting-${m.id}-${label}`,
      });
    }
  }
  return out;
}

/* a wall-clock time in tz -> the offset to subtract so Date parses it as that zone */
function tzOffsetMs(dateStr, hhmm, tz) {
  const asUTC = new Date(`${dateStr}T${hhmm}:00Z`);
  const parts = partsInTZ(asUTC, tz);
  const asZone = Date.UTC(parts.y, parts.m - 1, parts.d, parts.hh, parts.mm, 0);
  return asUTC.getTime() - asZone;
}

async function claim(c, key) {
  const r = await c.query('insert into nizami.sent (key) values ($1) on conflict do nothing returning key', [key]);
  return r.rowCount === 1;
}

async function main() {
  const started = Date.now();
  const c = await db();
  try {
    while (Date.now() - started < WINDOW_MIN * 60000) {
      const now = new Date();
      const subs = await c.query('select id, subscription, city, tz, lat, lng, method from nizami.subs');
      if (!subs.rowCount) { console.log('no subscriptions'); return; }

      const all = [];
      for (const s of subs.rows) all.push(...(await eventsFor(c, s, now)));

      const future = all
        .filter((e) => e.at > now.getTime() - 120000)
        .sort((a, b) => a.at - b.at);

      if (!future.length) { console.log('nothing scheduled'); return; }

      const next = future[0];
      const wait = next.at - Date.now();
      if (wait > WINDOW_MIN * 60000) { console.log('next event beyond this window:', next.title, new Date(next.at).toISOString()); return; }

      if (wait > 0) await sleep(wait);

      const lateBy = Date.now() - next.at;
      if (lateBy > 180000) {                                  // more than three minutes late: skip, do not spam
        await claim(c, next.key);
        console.log('skipped late event', next.title, Math.round(lateBy / 1000) + 's');
        continue;
      }

      if (!(await claim(c, next.key))) { continue; }           // another run got it

      const sub = subs.rows.find((s) => next.key.includes(`:${s.id}:`));
      if (!sub) continue;
      try {
        await webpush.sendNotification(sub.subscription, JSON.stringify({
          title: next.title, body: next.body, tag: next.tag, url: './',
        }), { TTL: 900, urgency: 'high' });
        console.log('sent', next.title, '·', next.body);
      } catch (e) {
        await c.query('delete from nizami.sent where key=$1', [next.key]);
        console.log('push failed', e?.statusCode, String(e?.body || e?.message || e).slice(0, 120));
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          await c.query('delete from nizami.subs where id=$1', [sub.id]);
        }
      }
    }
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
