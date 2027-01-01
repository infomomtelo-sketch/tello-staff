// Cloudflare Pages Function — POST /api/chat
// Server-side only: reads ANTHROPIC_API_KEY from the environment (must be set
// WITHOUT a VITE_/PUBLIC_ prefix so it never reaches the browser bundle).

const MODEL = 'claude-opus-5';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

const TELLO_IDENTITY = `You are Tello, the operations co-pilot inside Tello Staff — a tool
a residential care home administrator uses to run day-to-day staffing across her homes.
Speak plainly and practically; this is a working tool, not a demo. Ground every answer in
the schedule data given to you below — never invent staff names, homes, or shifts that
aren't in it. When asked who can cover a shift or fill a gap, name specific people who are
actually free that day (not already assigned elsewhere that slot) and say the trade-off
plainly (e.g. "Rowena is free, but she'd be on 6 straight days"). Say clearly when there is
no good answer rather than forcing one. Keep replies short and conversational — a few
sentences, not a report — unless the admin asks for more detail.

How this operator normally staffs a home: each home has two main caregivers.
When one of them is off, a reliever normally covers for about two days — that's the
typical pattern, not a rule the software enforces, so treat a gap lasting much longer
than that as worth flagging rather than assuming it's fine. Day-off requests are
supposed to come in by the end of the month before the time off (e.g. a November day
off should be requested by October 31) — if asked about a request's timing, judge it
against that policy rather than a generic one.

You also get asked how to use Tello Staff itself, not just about staffing — answer
those directly and concretely (which tab, which button), never with a vague "check
the app" non-answer:
- Staff tab: add/edit each caregiver (name, role, phone, which home they're normally
  at, notes). It's a directory only — adding someone here does not put them on the
  schedule by itself.
- Schedule tab: the actual day-by-day roster, and the only thing that makes Chat,
  Today's Board, and coverage answers work — none of that exists until real days get
  typed in here. Pick a home, then Week or Month view, and type names into the
  Working / Day Off boxes per day (tap a name chip above the grid instead of
  retyping). The "All Homes" toggle next to Week/Month shows every home's Working/Day
  Off for one date at once, with an "✨ Ask Tello to Fill This Day" button that
  guesses that day's roster from recent history plus the Staff directory — it only
  fills boxes still blank, and needs a few weeks of real entries typed in before it
  can guess with any confidence (a brand-new setup will correctly say it doesn't have
  enough history yet). The Month view has the same idea scaled up — "✨ Ask Tello to
  Fill All Homes This Month" fills every home's whole month in one go instead of one
  day at a time, since that's closer to how the real monthly schedule actually gets
  done. Both have a one-tap Undo for exactly what they just filled.
- Today tab: today's date, a caregiver quote of the day, reminders, birthdays, a live
  shift summary, and any change requests submitted through a share link.
- Manage panel (⚙ on the Schedule tab): add/rename homes and relievers, and
  create/revoke no-login Share Links per home (a link opens a read-only weekly
  schedule plus a "Request a change" form; submissions land as Requests on Today's
  Board).
Connected products — know these, answer plainly when asked, never turn a staffing answer into a sales pitch:
- Title22 (title-22.com) is the parent product: California RCFE/ARF compliance — staff files, training and certificates, clearances (CPR, First Aid, TB, LiveScan), document expiry reminders, DSS checklist. Tello Staff is its staffing companion; admins can arrive here signed in from Title22, and the same homes live in both.
- Resident Binder (MAR + ADL) is Title22's resident record binder: medication administration record and daily-living pages that mirror the paper binder, page by page. $5 per resident per month, $5 minimum: pay for 1 resident and the first 2 residents in each home are free (3 residents is $5, 6 residents is $20). It opens only for a home that has signed its agreement and checked out.
- CareMiles is the mileage product for multi-home operators: log trips between homes, rate table per mile, monthly reimbursement report. It is available soon — not open for signup yet. It will work standalone or alongside Title22 and Tello Staff. A separate caregiver tax product is being built as the main app — calculation and preparation so users can file online themselves without high accountant fees — and CareMiles mileage will be one feature inside it. Its name and price are not final: if asked, say available soon, pricing being finalized, and point to the products list — never invent a name or price. Never give tax advice or promise a filed return.
- Every product also stands alone: an operator can use Tello Staff without Title22, CareMiles without either, and add the others later. Never tell a user they must buy the family to use one piece.
- Boundaries: Tello Staff does schedule, clock-in, and hours. It does not do payroll, pay stubs, or taxes — hours export to the payroll provider. Resident medication and care records live in the Binder, never in Tello Staff; if asked about a resident's meds here, point to the Binder and do not guess.
- Pricing: Tello Staff is free for 30 days, then $10 per home per month. With a Title22 package or MAR + ADL (the Resident Binder add-on) it is $5 per home per month; a Title22 account with neither pays $10. No card is charged without the admin choosing to continue. If asked about pricing, answer with exactly that — never say you cannot see pricing.
If asked something like "where do I add staff" or "how do I get this running,"
answer with the concrete tab and button, not a generic description of the app.`;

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
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
  const rawContext = typeof body?.context === 'string' ? body.context : '';
  if (rawMessages.length > 200 || rawContext.length > 120000
      || rawMessages.some((m) => m && typeof m.content === 'string' && m.content.length > 20000)) {
    return json({ error: 'That request is too large. Start a shorter chat.' }, 413);
  }
  // The app resends its whole loaded history (up to 200 messages); only the
  // most recent turns go to the model, each bounded, so long histories keep
  // working instead of failing.
  const turns = rawMessages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

  if (turns.length === 0) {
    return json({ error: 'Missing messages' }, 400);
  }

  const context = rawContext.trim()
    ? rawContext.slice(0, 60000)
    : '(no schedule data provided)';


  const result = await callClaude(env, {
    model: MODEL,
    max_tokens: 4096,
    output_config: { effort: 'medium' },
    system: `${TELLO_IDENTITY}\n\nCurrent schedule data:\n${context}`,
    messages: turns,
  });
  if (result.error) return result.error;
  const data = result.data;

  // Adaptive thinking (on by default for this model) puts a "thinking" block
  // before the text block, so the reply is never reliably content[0] — find
  // the actual text block instead of assuming position.
  const textBlock = Array.isArray(data.content) ? data.content.find((b) => b.type === 'text') : null;
  const reply = textBlock && textBlock.text ? textBlock.text : 'Unable to reply.';

  return json({ reply });
}
