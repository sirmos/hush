// Decides which brain to use from the keys present in .env.
//   GROQ_API_KEY       -> Groq model chain (fast, free tier)
//   ANTHROPIC_API_KEY  -> Anthropic, used as a last-resort tier if Groq fails
//   neither            -> rule-based mock (testing only; never mixed into a live chain)
import { anthropicLlm, mockLlm } from './brain.js';
import { groqLlm } from './groq.js';
import { llmWithFallback } from './fallback.js';

export function pickLlm() {
  const tiers = [];
  if (process.env.GROQ_API_KEY) tiers.push({ name: 'groq', llm: groqLlm() });
  if (process.env.ANTHROPIC_API_KEY) tiers.push({ name: 'anthropic', llm: anthropicLlm() });
  if (!tiers.length) return { llm: mockLlm(), name: 'MOCK (no API keys set)' };
  return { llm: llmWithFallback(tiers), name: tiers.map((t) => t.name).join(' -> ') };
}