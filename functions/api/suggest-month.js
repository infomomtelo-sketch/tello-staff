// Cloudflare Pages Function — POST /api/suggest-month
// Server-side only: reads ANTHROPIC_API_KEY from the environment, same
// pattern as /api/chat and /api/suggest-day. Given one home's recent history
// plus the staff directory, asks Claude to guess Working/Day Off for every
// day of a whole target month, so the client can fill a full month for that
// home in one call instead of one day at a time. The client calls this once
// per home to keep each request small and fast, and so one home failing
// doesn't block the rest.

const MODEL = 'claude-opus-5';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

const SUGGEST_MONTH_SYSTEM = `You are Tello, helping a residential care home administrator fill in a
month's staffing roster for one home at a time. You're given that home's recent history (who worked,
who was off) for the weeks right before the target month, the staff directory, and any days within the
target month that are already filled in — leave those exactly as they are, don't spend effort guessing
for them, the admin's system ignores whatever you say for those dates anyway.

This home normally runs two main caregivers. When one of them is off, a reliever normally covers for
about two days — that's the typical pattern, not a hard rule. Use it, and whatever weekday each day off
tends to repeat on, to project a believable rotation across the whole month.

A name in the history may be followed by a time in parentheses, like "Peter (7am–3pm)" — that's an
actual shift time she typed in, not decoration. If someone's history consistently shows the same shift
time, carry it forward in your own answer using the exact same convention typed inline after their name
(e.g. "Peter, 7am-3pm") rather than dropping it; if a name has no time in the history, just write the
name with no time attached — don't invent one.

Using ONLY names that already appear in the history or the staff directory given to you — never invent
a name — fill in Working and Day Off for every date you're given in the target month, except the ones
already marked as filled. If the history is too thin to guess confidently for a stretch of days, leave
those days' fields as empty strings rather than guessing wildly — an empty guess beats a wrong one.

Respond with ONLY valid JSON, no markdown code fences, no commentary before or after, in exactly this
shape:
{"days":[{"date":"YYYY-MM-DD","working":"Name1\\nName2","dayOff":"Name3"}],"summary":"one short clause, under 30 words, describing the pattern you used for this home"}
Include exactly one entry per date given, in the same order. Use \\n between multiple names in the same
field, matching how the history is formatted.`;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const SUPABASE_URL = 'https://nwlhsshvqmbhemhxcran.supabase.co';
// The anon key is public by design — the same value already ships inside
// app/index.html — so it only identifies the project here. The user's
// session token is what proves they are signed in. A Pages env var of the
// same name wins when one is set, so rotation never needs a code change.
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im53bGhzc2h2cW1iaGVtaHhjcmFuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTEzOTIsImV4cCI6MjA5NTU2NzM5Mn0.2yASMx57IUNjEW8bMs8FwXnIz4cLsE1ftqD35QAOqE8';

// Only a signed-in Tello Staff admin may spend Anthropic calls. The app
// sends its Supabase session token; the server asks Supabase Auth whether
// that token belongs to a real signed-in user, and refuses (401) before any
// Claude call is made when it does not. The share and clock endpoints are
// untouched — they already carry their own link-token checks.
async function requireSignedIn(request, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return { error: json({ error: 'Sign in to Tello Staff to use Ask Tello.' }, 401) };
  const anonKey = env.SUPABASE_ANON_KEY || SUPABASE_ANON_KEY;
  let authRes;
  try {
    authRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    });
  } catch (err) {
    return { error: json({ error: `Could not check your sign-in: ${err.message}` }, 502) };
  }
  if (!authRes.ok) return { error: json({ error: 'Your sign-in has expired. Sign in again to use Ask Tello.' }, 401) };
  const user = await authRes.json().catch(() => null);
  if (!user || !user.id) return { error: json({ error: 'Your sign-in could not be checked. Sign in again to use Ask Tello.' }, 401) };
  return { user };
}

// ---- SecondRail -----------------------------------------------------------
// Anthropic first; OpenRouter (same Claude models, independent wallet) is
// the second rail. Billing / auth / rate / overloaded / network failures
// fail over automatically — one company's empty wallet must not starve
// Tello (Dec 14, 2026: Anthropic credit-too-low reached the user raw).
// Provider error bodies are logged server-side only, never returned.
// AI_PROVIDER=openrouter flips the primary rail. OPENROUTER_MODEL
// overrides the mapped OpenRouter model id.
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/messages';
const TELLO_UNAVAILABLE = 'Tello is unavailable right now. Try again in a few minutes.';

function aiErrorKind(status, message) {
  if (status === 402) return 'billing';
  if ((status === 400 || status === undefined) && /credit balance|insufficient credits|billing|payment method/i.test(message || '')) return 'billing';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate';
  if (status === 529 || (status !== undefined && status >= 500)) return 'overloaded';
  if (status === 408) return 'network';
  if (status === undefined) return 'network';
  return 'other';
}

// OpenRouter ids: anthropic/claude-<tier>-<major>.<minor> (dot, not dash).
function openrouterModelId(model) {
  if (model.includes('/')) return model;
  const m = model.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/);
  if (m) return `anthropic/claude-${m[1]}-${m[2]}.${m[3]}`;
  return `anthropic/${model}`;
}

function openrouterParams(params, env) {
  const { betas, fallbacks, output_config, ...rest } = params;
  return { ...rest, model: env.OPENROUTER_MODEL || openrouterModelId(String(params.model || '')) };
}

// Returns { data } on success, or { error: Response } with one short plain
// message. A plain 400 (malformed request) would fail on every rail, so it
// does not fail over — but its provider body still never reaches the user.
async function callClaude(env, params) {
  const rails = [];
  if (env.ANTHROPIC_API_KEY) rails.push({ name: 'anthropic', url: ANTHROPIC_URL, key: env.ANTHROPIC_API_KEY, body: params });
  if (env.OPENROUTER_API_KEY) rails.push({ name: 'openrouter', url: OPENROUTER_URL, key: env.OPENROUTER_API_KEY, body: openrouterParams(params, env) });
  if (!rails.length) return { error: json({ error: TELLO_UNAVAILABLE }, 503) };
  if ((env.AI_PROVIDER || '').toLowerCase() === 'openrouter' && rails.length > 1) rails.reverse();

  let lastKind = 'other';
  for (let i = 0; i < rails.length; i++) {
    const rail = rails[i];
    let status;
    let message = '';
    try {
      const res = await fetch(rail.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': rail.key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(rail.body),
      });
      status = res.status;
      const data = await res.json().catch(() => null);
      if (res.ok && data) return { data };
      message = (data && data.error && data.error.message) || '';
    } catch (err) {
      message = err && err.message ? err.message : '';
    }
    lastKind = aiErrorKind(status, message);
    console.error(`AI rail failed: ${rail.name} (${lastKind}, status ${status === undefined ? 'network' : status})`);
    if (lastKind === 'other' || i === rails.length - 1) break;
    console.error(`AI failover: ${rail.name} -> ${rails[i + 1].name} (${lastKind})`);
  }
  const httpStatus = ['billing', 'rate', 'overloaded', 'network'].includes(lastKind) ? 503 : 502;
  return { error: json({ error: TELLO_UNAVAILABLE }, httpStatus) };
}

export async function onRequestPost({ request, env }) {
  const auth = await requireSignedIn(request, env);
  if (auth.error) return auth.error;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

// Input-size caps, checked AFTER requireSignedIn (401 still comes first,
// before the body is even parsed) and before any model call, so a signed-in
// account cannot spend unbounded Anthropic credit on one giant request.
  const homeId = typeof body?.homeId === 'string' ? body.homeId : '';
  const homeName = typeof body?.homeName === 'string' ? body.homeName.slice(0, 200) : '';
  const monthLabel = typeof body?.monthLabel === 'string' ? body.monthLabel.slice(0, 100) : '';
  const dates = Array.isArray(body?.dates) ? body.dates.filter((x) => typeof x === 'string') : [];
  const existingDays = body?.existingDays && typeof body.existingDays === 'object' ? body.existingDays : {};
  const context = typeof body?.context === 'string' ? body.context.trim() : '';
  if (!homeId || !dates.length || !context) {
    return json({ error: 'Missing homeId, dates, or context' }, 400);
  }
  if (homeId.length > 100 || dates.length > 62
      || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))
      || Object.keys(existingDays).length > 62
      || JSON.stringify(existingDays).length > 30000
      || context.length > 60000) {
    return json({ error: 'That request is too large.' }, 413);
  }


  const existingLines = dates
    .filter((d) => existingDays[d] && (existingDays[d].working || existingDays[d].dayOff))
    .map((d) => `  ${d} — Working: ${existingDays[d].working || '(none)'}${existingDays[d].dayOff ? ` | Day off: ${existingDays[d].dayOff}` : ''}`);

  const userContent = [
    `Home: ${homeName} (id: ${homeId})`,
    `Target month: ${monthLabel}`,
    `Dates to fill, in order: ${dates.join(', ')}`,
    '',
    existingLines.length
      ? `ALREADY FILLED IN THIS MONTH (leave these as-is):\n${existingLines.join('\n')}`
      : 'ALREADY FILLED IN THIS MONTH: none yet.',
    '',
    context,
  ].join('\n');

  const result = await callClaude(env, {
      model: MODEL,
      max_tokens: 4096,
      output_config: { effort: 'medium' },
      system: SUGGEST_MONTH_SYSTEM,
      messages: [{ role: 'user', content: userContent }],
    });
  if (result.error) return result.error;
  const data = result.data;

  // Adaptive thinking (on by default for this model) puts a "thinking" block
  // before the text block, so the reply is never reliably content[0].
  const textBlock = Array.isArray(data.content) ? data.content.find((b) => b.type === 'text') : null;
  const raw = textBlock && textBlock.text ? textBlock.text.trim() : '';
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = null;
  }

  if (!parsed || !Array.isArray(parsed.days)) {
    return json({ error: "Tello couldn't put together a usable suggestion for this home — try again." }, 502);
  }

  const days = parsed.days
    .filter((d) => d && typeof d.date === 'string')
    .map((d) => ({
      date: d.date,
      working: typeof d.working === 'string' ? d.working : '',
      dayOff: typeof d.dayOff === 'string' ? d.dayOff : '',
    }));

  return json({ days, summary: typeof parsed.summary === 'string' ? parsed.summary : '' });
}
