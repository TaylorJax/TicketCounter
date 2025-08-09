import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import Database from 'better-sqlite3';
import axios from 'axios';
import cron from 'node-cron';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const __dirnameLocal = path.dirname(new URL(import.meta.url).pathname);

// Database setup
const dbPath = process.env.DB_PATH || path.join(__dirnameLocal, '..', '..', 'data.db');
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS artists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  genre TEXT NOT NULL,
  bandsintown_name TEXT NOT NULL
);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id INTEGER NOT NULL,
  artist_name TEXT NOT NULL,
  genre TEXT NOT NULL,
  event_id TEXT NOT NULL,
  date TEXT NOT NULL,
  venue TEXT,
  city TEXT,
  ticket_url TEXT,
  sellout_status TEXT DEFAULT 'unknown',
  face_value NUMERIC,
  secondary_floor_price NUMERIC,
  viral_flag INTEGER DEFAULT 0,
  dhi INTEGER DEFAULT 0,
  raw JSON,
  UNIQUE(event_id),
  FOREIGN KEY(artist_id) REFERENCES artists(id)
);
`);

// Seed initial artists (Christian genre starters). Can be edited later.
const seedArtists: Array<{ name: string; genre: string; bandsintown_name: string }> = [
  { name: 'Lauren Daigle', genre: 'Christian', bandsintown_name: 'Lauren Daigle' },
  { name: 'for KING & COUNTRY', genre: 'Christian', bandsintown_name: 'for KING & COUNTRY' },
  { name: 'Elevation Worship', genre: 'Christian', bandsintown_name: 'Elevation Worship' },
  { name: 'Casting Crowns', genre: 'Christian', bandsintown_name: 'Casting Crowns' },
  { name: 'TobyMac', genre: 'Christian', bandsintown_name: 'TobyMac' }
];

const insertArtist = db.prepare(
  'INSERT OR IGNORE INTO artists (name, genre, bandsintown_name) VALUES (@name, @genre, @bandsintown_name)'
);

db.transaction(() => {
  for (const a of seedArtists) insertArtist.run(a);
})();

// Helpers
interface EventRow {
  event_id: string;
  sellout_status: string;
  face_value: number | null;
  secondary_floor_price: number | null;
  viral_flag: number;
  dhi: number;
}
function computeDhi(params: {
  selloutStatus?: string;
  faceValue?: number | null;
  secondaryFloor?: number | null;
  viralFlag?: boolean;
  pastPerformanceScore?: number; // placeholder, 0-1
}): number {
  const sellout = params.selloutStatus === 'sold_out' ? 1 : params.selloutStatus === 'low' ? 0.6 : 0.2;
  const face = params.faceValue ?? 0;
  const floor = params.secondaryFloor ?? 0;
  let priceSignal = 0.5;
  if (face > 0 && floor > 0) {
    const ratio = floor / face; // >1 means resale above face
    priceSignal = Math.max(0, Math.min(1, (ratio - 0.7) / 0.8));
  }
  const viral = params.viralFlag ? 0.2 : 0;
  const history = params.pastPerformanceScore ?? 0.4;
  const base = 100 * (0.35 * sellout + 0.35 * priceSignal + 0.2 * history + viral);
  return Math.max(0, Math.min(100, Math.round(base)));
}

// Minimal viral flag placeholder (manual for MVP via events table field)

// Bandsintown fetch
async function fetchEventsForArtist(artistName: string) {
  const appId = process.env.BANDSINTOWN_APP_ID || 'tourdhi-mvp';
  const encoded = encodeURIComponent(artistName);
  const url = `https://rest.bandsintown.com/artists/${encoded}/events?app_id=${encodeURIComponent(appId)}&date=upcoming`;
  try {
    const { data } = await axios.get(url, { timeout: 20000, headers: { 'User-Agent': 'tourdhi-mvp' } });
    if (Array.isArray(data) && data.length > 0) return data;
  } catch (e) {
    // ignore and try fallback
  }
  // Fallback: Ticketmaster Discovery API
  const tmKey = process.env.TM_API_KEY;
  if (!tmKey) return [] as any[];
  const tmUrl = `https://app.ticketmaster.com/discovery/v2/events.json?apikey=${encodeURIComponent(tmKey)}&classificationName=music&size=100&keyword=${encodeURIComponent(artistName)}`;
  try {
    const { data } = await axios.get(tmUrl, { timeout: 20000 });
    const events = data?._embedded?.events || [];
    return events.map((e: any) => ({
      id: e.id,
      datetime: e.dates?.start?.dateTime || e.dates?.start?.localDate,
      venue: { name: e._embedded?.venues?.[0]?.name, city: e._embedded?.venues?.[0]?.city?.name, region: e._embedded?.venues?.[0]?.state?.stateCode, country: e._embedded?.venues?.[0]?.country?.countryCode },
      url: e.url,
      offers: [{ status: e.dates?.status?.code }]
    }));
  } catch (e) {
    return [] as any[];
  }
}

const upsertEventStmt = db.prepare(`
INSERT OR IGNORE INTO events (
  artist_id, artist_name, genre, event_id, date, venue, city, ticket_url, sellout_status, face_value, secondary_floor_price, viral_flag, dhi, raw
) VALUES (
  @artist_id, @artist_name, @genre, @event_id, @date, @venue, @city, @ticket_url, @sellout_status, @face_value, @secondary_floor_price, @viral_flag, @dhi, @raw
);
`);

const updateEventComputed = db.prepare(`
UPDATE events SET sellout_status=@sellout_status, viral_flag=@viral_flag, dhi=@dhi WHERE event_id=@event_id;
`);

async function syncAllArtists() {
  const artists = db.prepare('SELECT * FROM artists').all() as any[];
  for (const artist of artists) {
    try {
      const events = await fetchEventsForArtist(artist.bandsintown_name);
      for (const ev of events) {
        const eventId = String(ev.id);
        const date = ev.datetime || ev.starts_at || ev.startDate || '';
        const venueName = ev.venue?.name || '';
        const city = [ev.venue?.city, ev.venue?.region, ev.venue?.country].filter(Boolean).join(', ');
        const ticketUrl = ev.offers?.[0]?.url || ev.url || '';

        // Heuristic sellout. Bandsintown does not directly mark sold out for all; use offers/status when present.
        const status = (ev.offers?.[0]?.status || '').toLowerCase();
        const sellout_status = status.includes('sold') ? 'sold_out' : status.includes('limited') ? 'low' : 'available';

        const viral_flag = 0; // manual for MVP
        const dhi = computeDhi({ selloutStatus: sellout_status, faceValue: null, secondaryFloor: null, viralFlag: false });

        upsertEventStmt.run({
          artist_id: artist.id,
          artist_name: artist.name,
          genre: artist.genre,
          event_id: eventId,
          date,
          venue: venueName,
          city,
          ticket_url: ticketUrl,
          sellout_status,
          face_value: null,
          secondary_floor_price: null,
          viral_flag,
          dhi,
          raw: JSON.stringify(ev)
        });

        updateEventComputed.run({ event_id: eventId, sellout_status, viral_flag, dhi });
      }
    } catch (err) {
      console.error('Sync error for', artist.name, err);
    }
  }
}

// Cron: run every hour
cron.schedule('15 * * * *', () => {
  console.log('Running hourly sync...');
  syncAllArtists().then(() => console.log('Sync complete')).catch(console.error);
});

// API routes
app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/api/artists', (_req, res) => {
  const rows = db.prepare('SELECT * FROM artists ORDER BY name').all();
  res.json(rows);
});

app.post('/api/artists', async (req, res) => {
  const { name, genre, bandsintown_name } = req.body || {};
  if (!name || !genre || !bandsintown_name) {
    return res.status(400).json({ error: 'name, genre, bandsintown_name required' });
  }
  try {
    insertArtist.run({ name, genre, bandsintown_name });
    // sync only this artist quickly
    try {
      const events = await fetchEventsForArtist(bandsintown_name);
      for (const ev of events) {
        const eventId = String(ev.id);
        const date = ev.datetime || ev.starts_at || ev.startDate || '';
        const venueName = ev.venue?.name || '';
        const city = [ev.venue?.city, ev.venue?.region, ev.venue?.country].filter(Boolean).join(', ');
        const ticketUrl = ev.offers?.[0]?.url || ev.url || '';
        const status = (ev.offers?.[0]?.status || '').toLowerCase();
        const sellout_status = status.includes('sold') ? 'sold_out' : status.includes('limited') ? 'low' : 'available';
        const viral_flag = 0;
        const dhi = computeDhi({ selloutStatus: sellout_status, faceValue: null, secondaryFloor: null, viralFlag: false });
        const artistRow = db.prepare('SELECT * FROM artists WHERE bandsintown_name = ?').get(bandsintown_name) as any;
        upsertEventStmt.run({
          artist_id: artistRow.id,
          artist_name: artistRow.name,
          genre: artistRow.genre,
          event_id: eventId,
          date,
          venue: venueName,
          city,
          ticket_url: ticketUrl,
          sellout_status,
          face_value: null,
          secondary_floor_price: null,
          viral_flag,
          dhi,
          raw: JSON.stringify(ev)
        });
        updateEventComputed.run({ event_id: eventId, sellout_status, viral_flag, dhi });
      }
    } catch (e) {
      console.error('Artist sync error', e);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'insert_failed' });
  }
});

app.get('/api/events', (req, res) => {
  const { genre, artist, city, from, to, minDhi } = req.query as Record<string, string | undefined>;
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};

  if (genre) { clauses.push('genre = @genre'); params.genre = genre; }
  if (artist) { clauses.push('artist_name = @artist'); params.artist = artist; }
  if (city) { clauses.push('city LIKE @city'); params.city = `%${city}%`; }
  if (from) { clauses.push('date >= @from'); params.from = from; }
  if (to) { clauses.push('date <= @to'); params.to = to; }
  if (minDhi) { clauses.push('dhi >= @minDhi'); params.minDhi = Number(minDhi); }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM events ${where} ORDER BY date`).all(params);
  res.json(rows);
});

// Manual updates for MVP: update viral flag, sellout, floor price, face value
app.post('/api/events/:eventId/manual', (req, res) => {
  const { eventId } = req.params;
  const { sellout_status, face_value, secondary_floor_price, viral_flag } = req.body || {};

  const prior = db.prepare('SELECT * FROM events WHERE event_id = ?').get(eventId) as EventRow | undefined;
  if (!prior) return res.status(404).json({ error: 'Event not found' });

  const dhi = computeDhi({
    selloutStatus: sellout_status ?? prior.sellout_status,
    faceValue: (face_value ?? prior.face_value) as number | null,
    secondaryFloor: (secondary_floor_price ?? prior.secondary_floor_price) as number | null,
    viralFlag: Boolean((viral_flag ?? prior.viral_flag) as number),
    pastPerformanceScore: 0.4
  });

  db.prepare(`UPDATE events SET sellout_status=@sellout_status, face_value=@face_value,
    secondary_floor_price=@secondary_floor_price, viral_flag=@viral_flag, dhi=@dhi WHERE event_id=@event_id`)
    .run({ event_id: eventId, sellout_status, face_value, secondary_floor_price, viral_flag, dhi });

  res.json({ ok: true, dhi });
});

// Alerts (email/SMS) when DHI >= threshold or new events
import sgMail from '@sendgrid/mail';
import twilio from 'twilio';

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || '';
const ALERT_EMAIL_TO = process.env.ALERT_EMAIL_TO || '';
const ALERT_EMAIL_FROM = process.env.ALERT_EMAIL_FROM || '';
if (SENDGRID_API_KEY) sgMail.setApiKey(SENDGRID_API_KEY);

const TWILIO_SID = process.env.TWILIO_SID || '';
const TWILIO_TOKEN = process.env.TWILIO_TOKEN || '';
const TWILIO_FROM = process.env.TWILIO_FROM || '';
const ALERT_SMS_TO = process.env.ALERT_SMS_TO || '';
const twilioClient = TWILIO_SID && TWILIO_TOKEN ? twilio(TWILIO_SID, TWILIO_TOKEN) : null;

function maybeSendAlerts(items: Array<{ type: 'new' | 'sold_out' | 'high_dhi'; artist_name: string; city?: string; date?: string; dhi?: number; ticket_url?: string }>) {
  const threshold = Number(process.env.ALERT_DHI_THRESHOLD || 85);
  for (const ev of items) {
    const isHigh = (ev.dhi ?? 0) >= threshold;
    const shouldSend = ev.type === 'new' || ev.type === 'sold_out' || (ev.type === 'high_dhi' && isHigh);
    if (!shouldSend) continue;

    let subj = '';
    if (ev.type === 'new') subj = `New date: ${ev.artist_name} - ${ev.city || ''} (${ev.date || ''})`;
    else if (ev.type === 'sold_out') subj = `Sold out: ${ev.artist_name} - ${ev.city || ''} (${ev.date || ''})`;
    else subj = `High DHI: ${ev.artist_name} - ${ev.city || ''} (${ev.date || ''})`;

    const details = `DHI ${ev.dhi ?? 'n/a'} ${ev.ticket_url ? '\n' + ev.ticket_url : ''}`.trim();
    const body = `${subj}\n${details}`;

    if (SENDGRID_API_KEY && ALERT_EMAIL_TO && ALERT_EMAIL_FROM) {
      sgMail.send({ to: ALERT_EMAIL_TO, from: ALERT_EMAIL_FROM, subject: subj, text: body }).catch(console.error);
    }
    if (twilioClient && ALERT_SMS_TO && TWILIO_FROM) {
      twilioClient.messages.create({ to: ALERT_SMS_TO, from: TWILIO_FROM, body }).catch(console.error);
    }
  }
}

// Enhance sync to detect new events and alert
async function syncAllArtistsWithDiffs() {
  const artists = db.prepare('SELECT * FROM artists').all() as any[];
  const newEvents: Array<any> = [];
  const soldOutEvents: Array<any> = [];

  for (const artist of artists) {
    try {
      const events = await fetchEventsForArtist(artist.bandsintown_name);
      for (const ev of events) {
        const eventId = String(ev.id);
        const date = ev.datetime || ev.starts_at || ev.startDate || '';
        const venueName = ev.venue?.name || '';
        const city = [ev.venue?.city, ev.venue?.region, ev.venue?.country].filter(Boolean).join(', ');
        const ticketUrl = ev.offers?.[0]?.url || ev.url || '';
        const status = (ev.offers?.[0]?.status || '').toLowerCase();
        const sellout_status = status.includes('sold') ? 'sold_out' : status.includes('limited') ? 'low' : 'available';

        const prior = db.prepare('SELECT sellout_status, dhi FROM events WHERE event_id = ?').get(eventId) as any;
        const viral_flag = 0;
        const dhi = computeDhi({ selloutStatus: sellout_status, faceValue: null, secondaryFloor: null, viralFlag: false });

        upsertEventStmt.run({
          artist_id: artist.id,
          artist_name: artist.name,
          genre: artist.genre,
          event_id: eventId,
          date,
          venue: venueName,
          city,
          ticket_url: ticketUrl,
          sellout_status,
          face_value: null,
          secondary_floor_price: null,
          viral_flag,
          dhi,
          raw: JSON.stringify(ev)
        });
        updateEventComputed.run({ event_id: eventId, sellout_status, viral_flag, dhi });

        if (!prior) {
          newEvents.push({ type: 'new', artist_name: artist.name, city, date, dhi, ticket_url: ticketUrl });
          if (dhi >= Number(process.env.ALERT_DHI_THRESHOLD || 85)) {
            newEvents.push({ type: 'high_dhi', artist_name: artist.name, city, date, dhi, ticket_url: ticketUrl });
          }
        } else if (prior.sellout_status !== 'sold_out' && sellout_status === 'sold_out') {
          soldOutEvents.push({ type: 'sold_out', artist_name: artist.name, city, date, dhi, ticket_url: ticketUrl });
        } else if ((computeDhi({ selloutStatus: sellout_status, faceValue: null, secondaryFloor: null, viralFlag: false })) >= Number(process.env.ALERT_DHI_THRESHOLD || 85)) {
          newEvents.push({ type: 'high_dhi', artist_name: artist.name, city, date, dhi, ticket_url: ticketUrl });
        }
      }
    } catch (err) {
      console.error('Sync error for', artist.name, err);
    }
  }
  return { newEvents, soldOutEvents };
}

async function syncAndAlert() {
  const { newEvents, soldOutEvents } = await syncAllArtistsWithDiffs();
  maybeSendAlerts([...newEvents, ...soldOutEvents]);
}

// Public frontend
app.use(express.static(path.join(__dirnameLocal, '..', 'public')));

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirnameLocal, '..', 'public', 'index.html'));
});

app.post('/api/sync', async (_req, res) => {
  try {
    await syncAndAlert();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: 'sync_failed' });
  }
});

// Kick off initial sync on boot (non-blocking)
syncAndAlert().catch(console.error);

app.listen(PORT, () => {
  console.log(`Tour DHI server listening on :${PORT}`);
});