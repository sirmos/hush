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

console.log('\nAll offline checks passed.');