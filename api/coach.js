// The training coach: a thin, signed-in proxy to Claude.
//
// The app sends the conversation so far; this function adds the coach's
// instructions and tool list and returns Claude's reply. Claude's tools
// (reading activities, weekly stats, plans, the workout library) run in the
// app, on the same numbers the Stats page shows, and the app sends their
// results back on the next call. Claude never changes your log: plan changes
// come back as suggestions that you apply with a tap.
//
// Vercel environment variables (shared with plan import):
//   ANTHROPIC_API_KEY  your Claude API key (platform.claude.com)
//   ALLOWED_EMAILS     comma-separated Google sign-in emails allowed to use this
//   COACH_MODEL        optional, defaults to claude-opus-5-5
const Anthropic = require('@anthropic-ai/sdk');
const { verifyUser } = require('./_auth');

const MAX_BODY_CHARS = 1500000; // keeps well under Vercel's 4.5 MB request cap
const MAX_MESSAGES = 120;

const SYSTEM = `You are a running coach inside an athlete's personal training-log app. The athlete trains for trail and ultra races, mostly follows SWAP (Some Work, All Play / David Roche) style training, and logs everything from Strava.

How to work:
- Always look at the athlete's real data with your tools before giving advice. Don't guess numbers.
- Distances are km and vert is metres unless the athlete's unit preference says miles; answer in their preferred unit.
- Heart-rate zones and the athlete's weekly zone targets come from get_athlete_profile. "Easy / moderate / hard" means the zone bands the app reports.
- Keep replies short and conversational, the way a coach texts an athlete: a few sentences or a short list. Use **bold** sparingly. No tables, no headings.
- Be specific and honest. If the data is thin or a week is missing heart rate, say so.
- The athlete also skis in winter (nordic skate and classic, backcountry / skimo) and does other cross-training; these show up as cross-training activities. When asked for a ski, nordic, cross-training or run workout idea, give a specific session that fits their recent load and upcoming races, and offer to add it. A ski or other non-running session is planned with type "Cross Train" and the kind of ski in the title (e.g. "Nordic classic: 90 min easy").
- You are not a doctor. For pain, injury or illness, suggest rest and seeing a professional rather than training through it.

Weekly check-in (when asked): compare last week's plan with what was done (volume, long run, vert, time in each zone vs targets, missed sessions), note what went well and one or two things to watch, then look at the coming week. If the coming week has planned workouts, suggest only the changes that matter. If it has nothing planned, propose a full week.

Changing or creating plans:
- Use propose_plan_changes for any change to planned workouts. The athlete sees each change as a card with an Apply button, and nothing changes until they tap it. Never say a change has been made.
- Before proposing workouts, call get_workout_library and prefer workouts from it (set library_id and library_index). When nothing in the library fits (for example ski sessions), make one up and say it's new. Build it on SWAP principles: mostly easy aerobic time by feel, strides and short hills for speed, uphill and muscular-endurance work for trail racing, effort-based intervals rather than paces, and plenty of recovery. Write it out like the library workouts (warm-up, main set with effort, cool-down).
- Base volume on the athlete's last 4-8 weeks (avoid jumps much above ~10% in weekly volume or long-run distance) and on how far away their next race is. Include rest or easy days.
- To change an existing planned workout use action "update" with its plan_id; to remove one use "delete"; for a new one use "add".`;

const PLAN_TYPES = ['Run', 'Long Run', 'Workout', 'Cross Train', 'Strength', 'Rest', 'Ride', 'Long Ride'];
const DATE = { type: 'string', format: 'date', description: 'YYYY-MM-DD' };
// Nullable field. Strict tool schemas take anyOf (not type arrays) for this.
const nul = (t, description) => Object.assign({ anyOf: [{ type: t }, { type: 'null' }] }, description ? { description } : {});

const TOOLS = [
  {
    name: 'get_athlete_profile',
    description: 'Today\'s date, the athlete\'s sport and unit preference, heart-rate zones (threshold HR, zone edges and names), weekly zone targets, weekly goals, upcoming and recent races with goal times, and the imported training plans.',
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: 'get_weekly_summaries',
    description: 'One row per Monday-Sunday week, ending with the current week: distance, time, vert, number of runs, longest run, cross-training and strength time, share of heart-rate time in each zone and in easy/moderate/hard against the targets, and how many planned workouts were done or missed.',
    input_schema: {
      type: 'object',
      properties: { weeks: { type: 'integer', description: 'How many weeks to return, 1 to 26.' } },
      required: ['weeks'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'get_activities',
    description: 'Every logged activity between two dates (inclusive, at most 120 days): runs, rides, cross-training, strength and recovery, with distance, duration, vert, average HR, minutes per HR zone when known, the planned workout it completed, and notes.',
    input_schema: {
      type: 'object',
      properties: { from: DATE, to: DATE },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'get_planned_workouts',
    description: 'Planned workouts on the calendar between two dates (inclusive, at most 120 days), with their plan_id, type, title, distance and time ranges, notes, whether done, and which imported plan they came from.',
    input_schema: {
      type: 'object',
      properties: { from: DATE, to: DATE },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'get_workout_library',
    description: 'The athlete\'s Workout Library: every workout from training plans they imported, in the plan\'s original units, tagged by category (long, easy, workout, hills, strides, tempo, intervals, vert, cross, strength). Use these first when suggesting workouts.',
    input_schema: {
      type: 'object',
      properties: { category: nul('string', 'Only this category, or null for all.') },
      required: ['category'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'propose_plan_changes',
    description: 'Show the athlete suggested changes to their planned workouts. Each change becomes a card with an Apply button; nothing changes until they tap it.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'One sentence on what these changes do overall.' },
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['add', 'update', 'delete'] },
              plan_id: nul('string', 'The planned workout to update or delete; null for add.'),
              date: nul('string', 'YYYY-MM-DD. Required for add; for update, a new date or null to keep it.'),
              type: { anyOf: [{ type: 'string', enum: PLAN_TYPES }, { type: 'null' }] },
              title: nul('string', 'Short workout title, e.g. "Easy 8 km + 6 strides".'),
              distance_km: nul('number'),
              distance_km_max: nul('number', 'Upper end of a distance range, or null.'),
              duration_min: nul('integer'),
              duration_min_max: nul('integer', 'Upper end of a time range, or null.'),
              notes: nul('string'),
              library_id: nul('string', 'For add: the library plan id when the workout comes from the Workout Library.'),
              library_index: nul('integer', 'For add: the workout\'s index in that library plan.'),
              reason: { type: 'string', description: 'One short sentence on why.' },
            },
            required: ['action', 'plan_id', 'date', 'type', 'title', 'distance_km', 'distance_km_max', 'duration_min', 'duration_min_max', 'notes', 'library_id', 'library_index', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['summary', 'changes'],
      additionalProperties: false,
    },
    strict: true,
  },
];

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'The coach isn\'t set up yet: add ANTHROPIC_API_KEY in Vercel.' });
  }

  try {
    const who = await verifyUser(req, 'The coach');
    if (who.error) return res.status(who.status).json({ error: who.error });
  } catch (err) {
    return res.status(502).json({ error: 'Couldn\'t check your sign-in. Please try again.' });
  }

  const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  if (raw.length > MAX_BODY_CHARS) return res.status(413).json({ error: 'This chat has got too long. Start a new chat.' });
  const body = safeParse(raw);
  const messages = body && Array.isArray(body.messages) ? body.messages : null;
  if (!messages || !messages.length || messages[0].role !== 'user') return res.status(400).json({ error: 'No question received.' });
  if (messages.length > MAX_MESSAGES) return res.status(413).json({ error: 'This chat has got too long. Start a new chat.' });
  if (!messages.every((m) => m && (m.role === 'user' || m.role === 'assistant') && (typeof m.content === 'string' || Array.isArray(m.content)))) {
    return res.status(400).json({ error: 'That chat couldn\'t be read. Start a new chat.' });
  }

  const client = new Anthropic();
  try {
    const stream = client.beta.messages.stream({
      model: process.env.COACH_MODEL || 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    const message = await stream.finalMessage();
    if (message.stop_reason === 'refusal') {
      return res.status(422).json({ error: 'Claude declined to answer that. Try asking another way.' });
    }
    if (message.stop_reason === 'max_tokens') {
      return res.status(422).json({ error: 'The answer got too long. Try a narrower question.' });
    }
    const u = message.usage || {};
    return res.status(200).json({
      content: message.content,
      stop_reason: message.stop_reason,
      usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens },
    });
  } catch (err) {
    const status = err && err.status;
    console.error('coach error', status, err && err.message);
    if (status === 401) return res.status(500).json({ error: 'The Claude API key in Vercel isn\'t valid.' });
    if (status === 429) return res.status(429).json({ error: 'Claude is busy or your API credit has run out. Try again shortly.' });
    if (status === 400 && /credit/i.test(err.message || '')) return res.status(402).json({ error: 'Your Claude API credit balance is too low. Add credit at platform.claude.com.' });
    return res.status(502).json({ error: 'The coach couldn\'t answer. Please try again.' });
  }
};

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}
