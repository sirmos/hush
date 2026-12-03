// Offline checks: no phone, no network, no API keys.   Run: node test-offline.js
import assert from 'node:assert/strict';
import { mulawEncode, mulawDecode } from './audio.js';
import { TurnDetector } from './turns.js';
import { LocalTurnStt } from './stt.js';
import { CallPipeline } from './pipeline.js';
import { mockLlm } from './brain.js';

// ---- synthetic audio helpers (deterministic) ----
let seed = 12345;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const tone = (ms, amp = 6000) =>
  Int16Array.from({ length: ms * 8 }, (_, i) => Math.round(amp * 0.7 * Math.sin((2 * Math.PI * 300 * i) / 8000) + amp * 0.3 * Math.sin((2 * Math.PI * 1100 * i) / 8000)));
const noise = (ms, amp = 150) => Int16Array.from({ length: ms * 8 }, () => Math.round(rand() * amp));
const frames = (pcm) => {
  const mu = mulawEncode(pcm);
  const out = [];
  for (let i = 0; i < mu.length; i += 160) out.push(mu.subarray(i, i + 160));
  return out;
};

// 1) mu-law round trip
for (const amp of [100, 1000, 8000, 30000]) {
  const src = Int16Array.from({ length: 800 }, (_, i) => Math.round(amp * Math.sin(i / 7)));
  const back = mulawDecode(mulawEncode(src));
  for (let i = 0; i < src.length; i++) {
    assert.ok(Math.abs(back[i] - src[i]) <= 0.05 * Math.abs(src[i]) + 8, `roundtrip amp=${amp} i=${i}: ${src[i]} -> ${back[i]}`);
  }
}
console.log('PASS mu-law encode/decode round trip');

// 2) turn detection: two real turns + one 100 ms blip that must be ignored
{
  const turns = [];
  const det = new TurnDetector({ onTurn: (t) => turns.push(t) });
  const audio = [noise(1000), tone(1200), noise(1000), tone(100), noise(1000), tone(800), noise(1000)];
  for (const seg of audio) for (const f of frames(seg)) det.push(f);
  det.flush();
  assert.equal(turns.length, 2, `expected 2 turns, got ${turns.length}`);
  assert.ok(Math.abs(turns[0].speechMs - 1200) < 150, `turn 1 speechMs=${turns[0].speechMs}`);
  assert.ok(Math.abs(turns[1].speechMs - 800) < 150, `turn 2 speechMs=${turns[1].speechMs}`);
  console.log(`PASS turn detection (speech ${Math.round(turns[0].speechMs)} ms and ${Math.round(turns[1].speechMs)} ms; 100 ms blip ignored)`);
}

// 3) whole pipeline: audio -> STT (scripted) -> coach -> whispers -> summary
{
  const scripts = {
    user: ['I was double charged and I want a refund.', 'I would like the refund to my card please.'],
    rep: [
      'Let me look at your account.',
      "Our policy is that we can't refund duplicates after thirty days.",
      "I can escalate this. Your reference number is 48213 and you'll see it within five days.",
    ],
  };
  const whispers = [];
  const pipeline = new CallPipeline({
    goal: 'Get a refund of the duplicate charge.',
    llm: mockLlm(),
    coachOpts: { minGapMs: 0 },
    log: () => {},
    onWhisper: async (t) => whispers.push(t),
    makeStt: ({ role, onUtterance }) =>
      new LocalTurnStt({ onUtterance, transcribe: async () => scripts[role].shift() }),
  });

  const say = (role, ms = 900) => {
    for (const seg of [tone(ms), noise(1000)]) for (const f of frames(seg)) pipeline.media(role, f.toString('base64'));
  };
  say('user');
  say('rep');
  say('rep');
  say('user');
  say('rep');
  const summary = await pipeline.end();

  assert.equal(whispers.length, 2, `expected 2 whispers, got ${JSON.stringify(whispers)}`);
  assert.match(whispers[0], /supervisor/i);
  assert.match(whispers[1], /reference number/i);
  assert.match(summary, /48213/);
  console.log('PASS pipeline: 2 whispers, summary =', summary);
}

// 4) Groq adapters, with fetch faked (checks URLs, auth, request shape, parsing; not the real service)
{
  const { groqLlm, groqTranscribe } = await import('./groq.js');
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith('/chat/completions')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Sure! {"whisper":"Ask for a supervisor.","reason":"refusal","facts":[]}' } }] }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ text: calls.length > 2 ? 'Thank you.' : ' Hello there. ' }), { status: 200 });
  };
  try {
    const d = await groqLlm({ apiKey: 'k', model: 'm' })({ system: 'S', transcript: 'REP: no' });
    assert.equal(d.whisper, 'Ask for a supervisor.');
    assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(calls[0].init.headers.authorization, 'Bearer k');
    assert.equal(JSON.parse(calls[0].init.body).messages[0].role, 'system');

    const t = groqTranscribe({ apiKey: 'k' });
    assert.equal(await t(tone(500)), 'Hello there.');
    assert.equal(calls[1].url, 'https://api.groq.com/openai/v1/audio/transcriptions');
    assert.equal(calls[1].init.body.get('model'), 'whisper-large-v3-turbo');
    assert.equal(calls[1].init.body.get('file').type, 'audio/wav');
    assert.equal(await t(tone(500)), '', 'junk "Thank you." should be dropped');
    console.log('PASS Groq adapters (request shape, JSON parsing, junk filter)');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 5) Fallback behaviour: dead / rate-limited / garbage / slow models are skipped automatically
{
  const { groqLlm, groqTranscribe } = await import('./groq.js');
  const { llmWithFallback } = await import('./fallback.js');
  const real = globalThis.fetch;
  const seen = [];
  const good = JSON.stringify({ choices: [{ message: { content: '{"whisper":"Ask for a supervisor.","reason":"r","facts":[]}' } }] });
  globalThis.fetch = async (_url, init) => {
    const model = typeof init.body === 'string' ? JSON.parse(init.body).model : init.body.get('model');
    seen.push(model);
    if (model === 'm-429') return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } });
    if (model === 'm-404') return new Response('model not found', { status: 404 });
    if (model === 'm-garbage') return new Response(JSON.stringify({ choices: [{ message: { content: 'no json here' } }] }), { status: 200 });
    if (model === 'm-slow')
      return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    if (model === 'm-good') return new Response(good, { status: 200 });
    if (model === 'w-bad') return new Response('boom', { status: 503 });
    if (model === 'w-ok') return new Response(JSON.stringify({ text: 'Hello again.' }), { status: 200 });
    throw new Error('unexpected model ' + model);
  };
  const quiet = () => {};
  const req = { system: 'S', transcript: 'REP: no' };
  try {
    const llm = groqLlm({ apiKey: 'k', models: ['m-429', 'm-404', 'm-garbage', 'm-slow', 'm-good'], timeoutMs: 60, budgetMs: 2000, log: quiet });
    const d = await llm(req);
    assert.equal(d.whisper, 'Ask for a supervisor.');
    assert.deepEqual(seen, ['m-429', 'm-404', 'm-garbage', 'm-slow', 'm-good']);

    seen.length = 0;
    await llm(req); // second request: the four bad models are cooling down and get skipped
    assert.deepEqual(seen, ['m-good']);

    await assert.rejects(() => groqLlm({ apiKey: 'k', models: ['m-404'], log: quiet })(req), /all groq-llm models failed/);

    seen.length = 0;
    const text = await groqTranscribe({ apiKey: 'k', models: ['w-bad', 'w-ok'], log: quiet })(tone(500));
    assert.equal(text, 'Hello again.');
    assert.deepEqual(seen, ['w-bad', 'w-ok']);

    const tiers = llmWithFallback(
      [
        { name: 'a', llm: async () => { throw new Error('down'); } },
        { name: 'b', llm: async () => ({ whisper: 'x' }) },
      ],
      { log: quiet },
    );
    assert.equal((await tiers(req)).whisper, 'x');
    await assert.rejects(() => llmWithFallback([{ name: 'a', llm: async () => { throw new Error('down'); } }], { log: quiet })(req), /all llm tiers failed/);
    console.log('PASS fallback: 429/404/garbage/timeout skipped in order, cooldown skips dead models, STT and provider tiers fall through');
  } finally {
    globalThis.fetch = real;
  }
}

// 6) Whisper text is cleaned for speech, and the summary does not call a refusal a promise
{
  const { cleanWhisper, Coach } = await import('./brain.js');
  assert.equal(cleanWhisper('Ask for the 30‑day **policy** in "writing"'), 'Ask for the 30-day policy in writing');

  const llm = async () => ({
    whisper: null,
    reason: '',
    facts: [
      { type: 'refusal', value: 'no refund after thirty days' },
      { type: 'commitment', value: 'refund within five days' },
      { type: 'amount', value: '49 dollars' },
      { type: 'reference_number', value: '48213' },
    ],
  });
  const c = new Coach({ goal: 'g', llm });
  await c.onTurn({ speaker: 'rep', text: 'x' });
  const s = c.summary();
  assert.match(s, /Promised: refund within five days/);
  assert.match(s, /Refused: no refund after thirty days/);
  assert.doesNotMatch(s, /Promised:[^.]*thirty/);
  console.log('PASS whisper cleaning and summary wording');
}

console.log('\nAll offline checks passed.');