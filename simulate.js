// Run a scripted fake call through the brain. No phone, no Twilio.
//   node simulate.js          -> rule-based mock (no API key needed)
//   node simulate.js --live   -> real model (needs ANTHROPIC_API_KEY)
import 'dotenv/config';
import { Coach, mockLlm } from './brain.js';
import { pickLlm } from './providers.js';

const live = process.argv.includes('--live');
let llm = mockLlm();
let llmName = 'mock rules';
if (live) ({ llm, name: llmName } = pickLlm());

// dt = seconds since the previous turn, so we can test the whisper rate limit
const script = [
  { dt: 0, speaker: 'user', text: 'Hi, I was double charged on my internet bill last month and I want the 49 dollars refunded.' },
  { dt: 6, speaker: 'rep', text: 'Thanks for calling. Let me look at your account.' },
  { dt: 12, speaker: 'rep', text: "I see the duplicate charge. Unfortunately our policy is that we can't refund duplicates after thirty days." },
  { dt: 5, speaker: 'user', text: 'Which policy is that, exactly?' },
  { dt: 4, speaker: 'rep', text: "It's in the terms. I'm not able to make exceptions." }, // too soon after last whisper
  { dt: 8, speaker: 'user', text: 'I would like the refund to my card please.' },
  { dt: 25, speaker: 'rep', text: "Okay, I can escalate this. Your reference number is 48213 and you'll see the money within five days." },
  { dt: 6, speaker: 'rep', text: 'Is there anything else I can help with?' },
];

let clock = 0;
const coach = new Coach({
  goal: 'Get a refund of the 49 dollar duplicate charge back to my card.',
  llm,
  now: () => clock * 1000,
});

console.log(`mode: ${live ? `LIVE (${llmName})` : 'mock rules'}\n`);
for (const turn of script) {
  clock += turn.dt;
  const label = `[${String(clock).padStart(3)}s] ${turn.speaker.toUpperCase().padEnd(4)}`;
  console.log(`${label} ${turn.text}`);
  const t0 = Date.now();
  const out = await coach.onTurn(turn);
  const ms = Date.now() - t0; // how long the brain took to decide
  if (out?.whisper) console.log(`        >>> WHISPER: ${out.whisper}   (${out.reason})   [brain ${ms} ms]`);
  else if (out?.skipped) console.log(`        (suppressed: ${out.skipped})   [brain ${ms} ms]`);
  else if (out) console.log(`        (stayed silent)   [brain ${ms} ms]`);
}
console.log('\nSMS summary:\n' + coach.summary());