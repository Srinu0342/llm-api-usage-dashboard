// Per-million-token USD pricing. Cache read is billed at 0.1x input;
// cache creation at 1.25x (5m TTL) or 2x (1h TTL) input.
interface ModelPricing {
  input: number;
  output: number;
}

const PRICING: { match: RegExp; pricing: ModelPricing }[] = [
  { match: /opus/i, pricing: { input: 15, output: 75 } },
  { match: /fable/i, pricing: { input: 15, output: 75 } },
  { match: /sonnet/i, pricing: { input: 3, output: 15 } },
  { match: /haiku-3-5|haiku-3|claude-3-haiku/i, pricing: { input: 0.8, output: 4 } },
  { match: /haiku/i, pricing: { input: 1, output: 5 } },
];

const DEFAULT_PRICING: ModelPricing = { input: 3, output: 15 };

export function pricingFor(model: string): ModelPricing {
  for (const { match, pricing } of PRICING) {
    if (match.test(model)) return pricing;
  }
  return DEFAULT_PRICING;
}

export interface UsageLike {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}

export function estimateCostUsd(model: string, usage: UsageLike): number {
  const p = pricingFor(model);
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;

  let cacheWriteCost: number;
  if (usage.cache_creation) {
    const m5 = usage.cache_creation.ephemeral_5m_input_tokens ?? 0;
    const h1 = usage.cache_creation.ephemeral_1h_input_tokens ?? 0;
    cacheWriteCost = (m5 * 1.25 + h1 * 2) * p.input;
  } else {
    cacheWriteCost = (usage.cache_creation_input_tokens ?? 0) * 1.25 * p.input;
  }

  return (
    (input * p.input + output * p.output + cacheRead * 0.1 * p.input + cacheWriteCost) /
    1_000_000
  );
}
