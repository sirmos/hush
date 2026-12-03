// Groq adapters with automatic model fallback.
//  - If a model is missing, rate-limited, slow, down, or returns garbage, the SAME request
//    immediately retries on the next model in the chain.
//  - A failing model "cools down" for a while so later requests skip it instead of waiting.
//  - A time budget stops the chain: a whisper that arrives 10 seconds late is useless.
// Needs GROQ_API_KEY. Model names come from Groq's docs; override with HUSH_MODELS
// (comma-separated, best first) and GROQ_STT_MODELS if Groq renames anything.
import { parseDecision } from './brain.js';
import { pcm16ToWav } from './audio.js';

const BASE = 'https://api.groq.com/openai/v1';
// Best first. These are the chat models this key can actually use (checked via GET /models).
// qwen is a Groq "preview" model that may be withdrawn, so it goes last.
const LLM_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const STT_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'];

const list = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);

async function groqFetch(path, init, signal) {
  const res = await fetch(BASE + path, { ...init, signal });
  if (!res.ok) {
    const err = new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    err.retryAfter = Number(res.headers.get('retry-after')) || 0;
    throw err;
  }
  return res.json();
}

function cooldownMs(e) {
  if (e.name === 'AbortError') return 15_000; // too slow
  if (e.status === 404 || e.status === 401 || e.status === 403) return 600_000; // gone / bad key
  if (e.status === 400 && /model/i.test(e.message)) return 600_000;
  if (e.status === 429) return Math.min(120_000, Math.max(5_000, (e.retryAfter || 30) * 1000));
  if (e.status >= 500) return 20_000;
  if (e.code === 'UNPARSEABLE') return 5_000;
  return 10_000; // network error etc.
}

class Chain {
  constructor({ name, models, timeoutMs, budgetMs, log }) {
    Object.assign(this, { name, models, timeoutMs, budgetMs, log });
    this.coolUntil = new Map();
  }

  async run(call) {
    const start = Date.now();
    let order = this.models.filter((m) => (this.coolUntil.get(m) || 0) <= start);
    if (!order.length) order = this.models; // everything is cooling down: try anyway
    const errors = [];
    for (const model of order) {
      const remaining = this.budgetMs - (Date.now() - start);
      if (remaining <= 0) {
        errors.push('time budget used up');
        break;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(this.timeoutMs, remaining));
      try {
        const out = await call(model, ctrl.signal);
        if (model !== order[0]) this.log(`${this.name}: answered by fallback model ${model}`);
        return out;
      } catch (e) {
        this.coolUntil.set(model, Date.now() + cooldownMs(e));
        const why = e.name === 'AbortError' ? 'timed out' : e.message.slice(0, 120);
        this.log(`${this.name}: ${model} failed (${why}), trying next`);
        errors.push(`${model}: ${why}`);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`all ${this.name} models failed: ${errors.join(' | ')}`);
  }
}

/** Whisper brain on Groq chat models, with fallback. Same shape as anthropicLlm in brain.js. */
export function groqLlm({
  apiKey = process.env.GROQ_API_KEY,
  models = [],
  timeoutMs = 3000, // per model
  budgetMs = 6000, // for the whole chain
  log = console.log,
} = {}) {
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  const chainModels = models.length
    ? models
    : list(process.env.HUSH_MODELS).length
      ? list(process.env.HUSH_MODELS)
      : [...new Set([process.env.HUSH_MODEL, ...LLM_MODELS].filter(Boolean))];
  const chain = new Chain({ name: 'groq-llm', models: chainModels, timeoutMs, budgetMs, log });

  return ({ system, transcript }) =>
    chain.run(async (model, signal) => {
      const data = await groqFetch(
        '/chat/completions',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: 700, // headroom: some models spend tokens "thinking" first
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: transcript },
            ],
          }),
        },
        signal,
      );
      const d = parseDecision(data.choices?.[0]?.message?.content ?? '');
      if (d.reason === 'unparseable') {
        const e = new Error('model returned unparseable output');
        e.code = 'UNPARSEABLE';
        throw e;
      }
      return d;
    });
}

// Whisper sometimes "hears" words in silence or line noise. Drop the usual suspects.
const JUNK = /^(you|thank you|thanks|thanks for watching|bye)[.!\s]*$/i;

/** transcribe(pcmInt16) -> Promise<string>, for use with LocalTurnStt in stt.js. With fallback. */
export function groqTranscribe({
  apiKey = process.env.GROQ_API_KEY,
  models = [],
  language = process.env.HUSH_LANG || 'en',
  timeoutMs = 6000,
  budgetMs = 9000,
  log = console.log,
} = {}) {
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  const chainModels = models.length ? models : list(process.env.GROQ_STT_MODELS).length ? list(process.env.GROQ_STT_MODELS) : STT_MODELS;
  const chain = new Chain({ name: 'groq-stt', models: chainModels, timeoutMs, budgetMs, log });

  return async (pcm) => {
    const wav = pcm16ToWav(pcm, 8000);
    const text = await chain.run(async (model, signal) => {
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'turn.wav');
      form.append('model', model);
      form.append('language', language);
      form.append('response_format', 'json');
      form.append('temperature', '0');
      const data = await groqFetch('/audio/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${apiKey}` }, body: form }, signal);
      return (data.text || '').trim();
    });
    return JUNK.test(text) ? '' : text;
  };
}