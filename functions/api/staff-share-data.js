// Cloudflare Pages Function — GET /api/staff-share-data?token=...&month=YYYY-MM
// Powers the public, unauthenticated personal schedule page (/my-shift.html)
// — a staff member's own "where + what time do I work" view, for a whole
// calendar month at a time (?month defaults to the current month). Same
// security pattern as /api/share-data.js: reads via the Supabase SERVICE
// ROLE key (bypasses RLS) rather than loosening RLS, with the token itself
// as the access control, validated here on the server, never in the browser.
//
// Matching a name against the schedule is necessarily best-effort: the
// Schedule Board is free text, not a dropdown of staff IDs, so a person's
// shift is found by looking for their exact (case-insensitive) name in each
// home's working_shifts (for a time) or day_off text (for a day off) across
// every home, not by any real foreign key.

const SUPABASE_URL = 'https://nwlhsshvqmbhemhxcran.supabase.co';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Cloudflare runs in UTC, so "today" has to be taken in the home's own time
// zone. Returns noon on that calendar date, safe for day and month arithmetic.
function localNow(timeZone) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  } catch {
    return localNow('America/Los_Angeles');
  }
  const p = {};
  parts.forEach((x) => { p[x.type] = x.value; });
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day, 12));
}

function toISODate(d) {
  const tz = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return tz.toISOString().slice(0, 10);
}

function monthKey(year, monthIndex) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}

function parseMonthParam(monthStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(monthStr || '');
  if (!m) return null;
  const monthIndex = Number(m[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { year: Number(m[1]), monthIndex };
}

function namesMatch(a, b) {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

async function supabaseGet(path, serviceKey) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

// Session tokens issued by /api/staff-clock after an employee-number + PIN
// sign-in (same signing as staff-clock.js). They let the signed-in clock page
// show that person's own schedule.
const enc = new TextEncoder();
function b64urlToBytes(str) {
  const b = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
async function readSession(token, serviceKey) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const key = await crypto.subtle.importKey('raw', enc.encode(`tello-clock-session:${serviceKey}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, b64urlToBytes(sig), enc.encode(body)))) return null;
    const p = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
    return p && p.u && p.s && p.exp > Date.now() ? p : null;
  } catch { return null; }
}

async function handleGet({ request, env }) {
  const url = new URL(request.url);
  const auth = request.headers.get('Authorization') || '';
  const sessionToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const token = (url.searchParams.get('token') || '').trim();
  if (!token && !sessionToken) return json({ error: 'Missing token' }, 400);

  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    return json({ error: 'SUPABASE_SERVICE_ROLE_KEY is not configured on the server' }, 500);
  }

  let link;
  if (sessionToken) {
    const sess = await readSession(sessionToken, serviceKey);
    if (!sess) return json({ error: 'Please sign in again.', code: 'signin_required' }, 401);
    link = { user_id: sess.u, staff_id: sess.s };
  } else {
    const linkQuery = `tello_staff_share_links?token=eq.${encodeURIComponent(token)}&revoked_at=is.null&select=*`;
    const { ok: linkOk, status: linkStatus, data: links } = await supabaseGet(linkQuery, serviceKey);
    if (!linkOk) {
      // Not "the link is bad" — the server itself could not read the database.
      return json({ error: `The server could not check this link (database answered ${linkStatus}). The SUPABASE_SERVICE_ROLE_KEY setting in Cloudflare is probably missing or from a different Supabase project.` }, 500);
    }
    if (!Array.isArray(links) || links.length === 0 || !links[0].staff_id) {
      return json({ error: 'This link is invalid or has been revoked.' }, 404);
    }
    link = links[0];
  }

  const { ok: staffOk, data: staffRows } = await supabaseGet(
    `tello_staff_members?id=eq.${encodeURIComponent(link.staff_id)}&user_id=eq.${link.user_id}&select=name`,
    serviceKey
  );
  if (!staffOk || !Array.isArray(staffRows) || staffRows.length === 0) {
    return json({ error: 'This staff member no longer exists.' }, 404);
  }
  const staffName = staffRows[0].name;

  const { ok: configOk, data: configRows } = await supabaseGet(
    `tello_staff_config?user_id=eq.${link.user_id}&select=*`,
    serviceKey
  );
  if (!configOk || !Array.isArray(configRows) || configRows.length === 0) {
    return json({ error: 'Could not load schedule data.' }, 500);
  }
  const homes = configRows[0].homes || [];
  const homeIds = homes.map((h) => h.id);
  const homeNameById = {};
  homes.forEach((h) => { homeNameById[h.id] = h.name; });

  const now = localNow(configRows[0].clock_settings?.timezone);
  const todayStr = toISODate(now);
  const { year, monthIndex } = parseMonthParam(url.searchParams.get('month'))
    || { year: now.getFullYear(), monthIndex: now.getMonth() };

  const monthStart = new Date(year, monthIndex, 1);
  const monthEnd = new Date(year, monthIndex + 1, 0);
  const daysInMonth = monthEnd.getDate();
  const startStr = toISODate(monthStart);
  const endStr = toISODate(monthEnd);
  const prevMonthDate = new Date(year, monthIndex - 1, 1);
  const nextMonthDate = new Date(year, monthIndex + 1, 1);

  let rows = [];
  if (homeIds.length) {
    const { data } = await supabaseGet(
      `tello_staff_schedule_days?user_id=eq.${link.user_id}&entity_kind=eq.home&entity_id=in.(${homeIds.join(',')})&date=gte.${startStr}&date=lte.${endStr}&select=entity_id,date,day_off,working_shifts`,
      serviceKey
    );
    rows = Array.isArray(data) ? data : [];
  }

  // date -> { shifts: [{homeName, start, end}], dayOff: bool }
  const byDate = {};
  rows.forEach((row) => {
    const bucket = byDate[row.date] || { shifts: [], dayOff: false };
    const homeName = homeNameById[row.entity_id] || 'Unknown home';
    (Array.isArray(row.working_shifts) ? row.working_shifts : []).forEach((s) => {
      if (s && typeof s.name === 'string' && namesMatch(s.name, staffName)) {
        bucket.shifts.push({ homeName, start: s.start || null, end: s.end || null });
      }
    });
    (row.day_off || '').split('\n').forEach((line) => {
      if (line.trim() && namesMatch(line, staffName)) bucket.dayOff = true;
    });
    byDate[row.date] = bucket;
  });

  const days = Array.from({ length: daysInMonth }, (_, i) => {
    const date = new Date(year, monthIndex, i + 1);
    const dateStr = toISODate(date);
    const bucket = byDate[dateStr] || { shifts: [], dayOff: false };
    const status = bucket.shifts.length ? 'working' : (bucket.dayOff ? 'dayOff' : 'none');
    return {
      date: dateStr,
      dayOfMonth: i + 1,
      weekday: date.toLocaleDateString('en-US', { weekday: 'short' }),
      status,
      shifts: bucket.shifts,
    };
  });

  return json({
    staffName,
    today: todayStr,
    monthLabel: monthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
    month: monthKey(year, monthIndex),
    prevMonth: monthKey(prevMonthDate.getFullYear(), prevMonthDate.getMonth()),
    nextMonth: monthKey(nextMonthDate.getFullYear(), nextMonthDate.getMonth()),
    days,
  });
}

// Any unexpected crash comes back as JSON with the reason, never a bare HTML error page.
export async function onRequestGet(ctx) {
  try {
    return await handleGet(ctx);
  } catch (err) {
    return json({ error: `Server error: ${err && err.message ? err.message : err}` }, 500);
  }
}
