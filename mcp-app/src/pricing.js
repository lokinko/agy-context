'use strict';

// USD per 1M tokens pricing table
const MODEL_PRICING_TIERS = [
  {
    id: 'claude-opus',
    patterns: [/claude.*opus/i, /opus[-\s]*4/i, /opus[-\s]*5/i],
    rates: { input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0 }
  },
  {
    id: 'claude-sonnet',
    patterns: [/claude.*sonnet/i, /sonnet[-\s]*[345]/i],
    rates: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }
  },
  {
    id: 'claude-haiku',
    patterns: [/claude.*haiku/i, /haiku/i],
    rates: { input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4.0 }
  },
  {
    id: 'gemini-4-hydrogen',
    patterns: [/gemini[-\s]*4.*hydrogen/i, /orchestrator.*hydrogen/i, /gemini.*hydrogen/i],
    rates: { input: 2.0, cacheRead: 0.2, cacheWrite: 2.5, output: 12.0 }
  },
  {
    id: 'gemini-4-carbon',
    patterns: [/gemini[-\s]*4.*carbon/i, /orchestrator.*carbon/i, /gemini.*carbon/i, /^gemini-pro-orchestrator$/i],
    rates: { input: 0.6, cacheRead: 0.06, cacheWrite: 0.75, output: 5.0 }
  },
  {
    id: 'gemini-4-argon',
    patterns: [/gemini[-\s]*4.*argon/i, /orchestrator.*argon/i, /gemini.*argon/i],
    rates: { input: 0.25, cacheRead: 0.025, cacheWrite: 0.3125, output: 2.0 }
  },
  {
    id: 'gemini-4-neon',
    patterns: [/gemini[-\s]*4.*neon/i, /orchestrator.*neon/i, /gemini.*neon/i, /gemini[-\s]*3.*pro/i, /gemini[-\s]*2\.5.*pro/i, /gemini.*pro/i],
    rates: { input: 1.25, cacheRead: 0.125, cacheWrite: 1.5625, output: 10.0 }
  },
  {
    id: 'gemini-flash',
    patterns: [/gemini.*flash/i, /gemini[-\s]*3\.\d+/i, /gemini[-\s]*2\.5/i],
    rates: { input: 0.3, cacheRead: 0.03, cacheWrite: 0.375, output: 2.5 }
  },
  {
    id: 'gpt-oss',
    patterns: [/gpt[-\s]*oss/i],
    rates: { input: 0.2, cacheRead: 0.05, cacheWrite: 0.2, output: 0.8 }
  },
  {
    id: 'gpt-6-codex',
    patterns: [/codex/i, /gpt[-\s]*6/i, /gpt[-\s]*5/i],
    rates: { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0 }
  },
  {
    id: 'gpt-4o',
    patterns: [/gpt[-\s]*4o/i, /gpt[-\s]*4/i],
    rates: { input: 2.5, cacheRead: 1.25, cacheWrite: 2.5, output: 10.0 }
  },
  {
    id: 'openai-reasoning',
    patterns: [/\bo[134](?:-mini|-pro)?\b/i],
    rates: { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 }
  }
];

function lookupModelPricing(modelName) {
  const name = String(modelName || '').trim();
  if (!name) return null;
  for (const tier of MODEL_PRICING_TIERS) {
    if (tier.patterns.some(re => re.test(name))) {
      return { id: tier.id, ...tier.rates };
    }
  }
  return null;
}

function estimateCallCostUsd(call) {
  if (!call || typeof call !== 'object') return { priced: false, costUsd: null };
  const tier = lookupModelPricing(call.model || call.modelRaw || '');
  if (!tier) return { priced: false, costUsd: null };

  const cacheRead = Math.max(0, Number(call.cacheReadTokens ?? call.cached ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(call.cacheWriteTokens ?? call.cacheWrite ?? 0) || 0);
  // In meter-core, uncachedInput = rawInput + cacheWrite; extract rawInput when cacheWrite is known.
  const rawInput = call.inputTokens !== undefined && call.inputTokens !== null
    ? Math.max(0, Number(call.inputTokens) || 0)
    : Math.max(0, (Number(call.uncachedInput ?? 0) || 0) - cacheWrite);
  const output = Math.max(0, Number(call.outputTokens ?? call.output ?? 0) || 0);

  const costUsd = (
    rawInput * tier.input +
    cacheWrite * tier.cacheWrite +
    cacheRead * tier.cacheRead +
    output * tier.output
  ) / 1e6;

  return {
    priced: true,
    costUsd: Number.isFinite(costUsd) ? Number(costUsd.toFixed(6)) : 0
  };
}

function formatCurrency(costUsd, options = {}) {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(Number(costUsd))) {
    return '—';
  }
  const currency = options.currency === 'USD' ? 'USD' : 'CNY';
  const rate = Number.isFinite(Number(options.usdToCny)) && Number(options.usdToCny) > 0
    ? Number(options.usdToCny)
    : 7.25;
  const raw = Number(costUsd) * (currency === 'CNY' ? rate : 1);
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (raw > 0 && raw < 0.01) {
    return `${symbol}0.01`;
  }
  return `${symbol}${raw.toFixed(2)}`;
}

module.exports = {
  MODEL_PRICING_TIERS,
  lookupModelPricing,
  estimateCallCostUsd,
  formatCurrency
};
