// Hush "brain": live transcript turns in -> whisper decisions + extracted facts out.
// No Twilio code here, so it can be tested offline (see simulate.js).

const DEFAULTS = {
  minGapMs: 15000, // never whisper more often than this
  maxWhispers: 5, // per call
  windowTurns: 14, // transcript turns sent to the model
  maxWhisperWords: 12, // a whisper must fit in about 3 seconds of speech
};

/** Make model output safe to read aloud: plain ASCII punctuation, no markdown. */
export function cleanWhisper(w) {
  return String(w)
    .replace(/[‐-―−]/g, '-') // fancy hyphens the voice may mispronounce
    .replace(/[‘’]/g, "'")
    .replace(/[“”"]/g, '')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const SYSTEM = `You are Hush, a silent co-pilot whispering to a person (the USER) during a live phone call with someone else (the REP). Only the user hears you.
Goal of the call, from the user: {{GOAL}}

After each REP turn, decide whether to whisper ONE short instruction to the user.
Whisper only at high-value moments: the rep contradicts something said earlier, gives a vague refusal, offers a reference number or commitment the user should lock in, drifts away from the user's goal, or a clear next step opens (supervisor, written confirmation, deadline).
Rules: at most {{MAXW}} words, imperative. It will be read aloud by a text-to-speech voice, so use plain words only: no symbols, no quotation marks, no abbreviations. No legal or medical claims. Never invent facts or policies. If unsure, stay silent. Most turns should be silent.
Also extract concrete facts from the REP's latest turn. Fact types:
- reference_number: a ticket, case or confirmation ID.
- commitment: something the REP promises to DO, with any deadline (for example "refund within five days").
- refusal: something the REP says they will NOT or cannot do.
- amount: a money figure that matters.
- name: the REP's name.
Never label a refusal or a policy as a commitment.
Reply with ONLY JSON:
{"whisper": string|null, "reason": string, "facts": [{"type":"reference_number|commitment|refusal|amount|name","value":string}]}`;

export class Coach {
  /**
   * @param {object} cfg
   * @param {string} cfg.goal  what the user wants from this call
   * @param {Function} cfg.llm async ({system, transcript}) => {whisper, reason, facts}
   * @param {Function} [cfg.now] clock (injectable for tests)
   */
  constructor({ goal, llm, now = Date.now, opts = {} }) {
    this.goal = goal;
    this.llm = llm;
    this.now = now;
    this.opts = { ...DEFAULTS, ...opts };
    this.turns = [];
    this.facts = [];
    this.whispers = [];
    this.lastWhisperAt = -Infinity;
  }

  /** Call once per completed utterance. speaker is 'user' or 'rep'.
   *  Returns {whisper, reason, skipped?} for rep turns, null for user turns. */
  async onTurn({ speaker, text }) {
    this.turns.push({ speaker, text });
    if (speaker !== 'rep') return null;

    let d;
    try {
      d = await this.llm({ system: this.#system(), transcript: this.#transcript() });
    } catch (e) {
      // A failed model call must never break the call: stay silent.
      return { whisper: null, reason: `llm error: ${e.message}`, skipped: 'error' };
    }

    for (const f of d.facts || []) this.#addFact(f);

    let w = typeof d.whisper === 'string' ? cleanWhisper(d.whisper) : '';
    if (!w) return { whisper: null, reason: d.reason || '' };

    const t = this.now();
    if (this.whispers.length >= this.opts.maxWhispers)
      return { whisper: null, reason: d.reason, skipped: 'max-whispers' };
    if (t - this.lastWhisperAt < this.opts.minGapMs)
      return { whisper: null, reason: d.reason, skipped: 'too-soon' };
    if (this.whispers.at(-1)?.toLowerCase() === w.toLowerCase())
      return { whisper: null, reason: d.reason, skipped: 'duplicate' };

    w = w.split(/\s+/).slice(0, this.opts.maxWhisperWords).join(' ');
    this.lastWhisperAt = t;
    this.whispers.push(w);
    return { whisper: w, reason: d.reason };
  }

  /** Short post-call SMS body. */
  summary() {
    const by = (type) => this.facts.filter((f) => f.type === type).map((f) => f.value);
    const parts = [];
    const refs = by('reference_number');
    parts.push(refs.length ? `Ref: ${refs.join(', ')}` : 'No reference number given - ask for one next time.');
    const commits = [...by('commitment'), ...by('deadline')];
    if (commits.length) parts.push(`Promised: ${commits.join('; ')}`);
    const refusals = by('refusal');
    if (refusals.length) parts.push(`Refused: ${refusals.join('; ')}`);
    const amounts = by('amount');
    if (amounts.length) parts.push(`Amounts: ${amounts.join(', ')}`);
    const names = by('name');
    if (names.length) parts.push(`Spoke to: ${names.join(', ')}`);
    return `Hush summary - ${parts.join('. ')}.`.slice(0, 600);
  }

  #addFact(f) {
    if (!f?.type || !f?.value) return;
    const key = `${f.type}:${String(f.value).toLowerCase()}`;
    if (!this.facts.some((x) => `${x.type}:${String(x.value).toLowerCase()}` === key))
      this.facts.push({ type: f.type, value: String(f.value) });
  }

  #system() {
    return SYSTEM.replace('{{GOAL}}', this.goal).replace('{{MAXW}}', this.opts.maxWhisperWords);
  }

  #transcript() {
    return this.turns
      .slice(-this.opts.windowTurns)
      .map((t) => `${t.speaker.toUpperCase()}: ${t.text}`)
      .join('\n');
  }
}

// ---------- LLM adapters ----------

export function parseDecision(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b < a) return { whisper: null, reason: 'unparseable', facts: [] };
  try {
    return JSON.parse(text.slice(a, b + 1));
  } catch {
    return { whisper: null, reason: 'unparseable', facts: [] };
  }
}

/** Real model via the Anthropic Messages API. Pick a fast model: whispers must land in ~1-2s. */
export function anthropicLlm({
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.HUSH_MODEL || 'claude-haiku-5-5',
} = {}) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  return async ({ system, transcript }) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 250,
        system,
        messages: [{ role: 'user', content: transcript }],
      }),
      signal: AbortSignal.timeout(6000), // a whisper that late is useless
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const data = await res.json();
    return parseDecision(data.content?.[0]?.text ?? '');
  };
}

/** Offline stand-in using simple rules, so the pipeline can be tested without a key. */
export function mockLlm() {
  return async ({ transcript }) => {
    const last = transcript.trim().split('\n').at(-1).replace(/^REP:\s*/, '');
    const facts = [];
    let whisper = null;
    let reason = 'nothing notable';

    const ref = last.match(
      /(?:reference|ticket|case|confirmation)(?:\s+number)?(?:\s+is)?\s+(?=[A-Z0-9-]*\d)([A-Z0-9-]{4,})/i,
    );
    if (ref) facts.push({ type: 'reference_number', value: ref[1] });
    const days = last.match(/within\s+([a-z0-9]+)\s+(?:business\s+)?days?/i);
    if (days) facts.push({ type: 'commitment', value: `within ${days[1]} days` });

    if (/\b(can't|cannot|unable|not able|policy)\b/i.test(last)) {
      whisper = 'Ask which policy says that, and request a supervisor.';
      reason = 'refusal citing policy';
    } else if (ref) {
      whisper = 'Repeat that reference number back to lock it in.';
      reason = 'reference number given';
    } else if (days) {
      whisper = 'Ask them to confirm that deadline in writing.';
      reason = 'commitment made';
    }
    return { whisper, reason, facts };
  };
}