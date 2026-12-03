// Tries several LLM providers in order. adapters = [{name, llm}, ...]
export function llmWithFallback(adapters, { log = console.log } = {}) {
  return async (req) => {
    const errs = [];
    for (const { name, llm } of adapters) {
      try {
        return await llm(req);
      } catch (e) {
        const msg = String(e.message).slice(0, 160);
        log(`llm tier "${name}" failed: ${msg}`);
        errs.push(`${name}: ${msg}`);
      }
    }
    throw new Error(`all llm tiers failed: ${errs.join(' | ')}`);
  };
}