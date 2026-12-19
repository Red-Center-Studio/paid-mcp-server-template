import { D1NonceStore, type TollboothConfig, type TollboothRouteConfig } from '@redcenterstudio/agent-tollbooth-edge';
import { TOOLS } from './tools';

export interface Env {
  /** "sandbox" (default, test payments only) or "x402" (real USDC). */
  TOLLBOOTH_MODE?: string;
  /** Your wallet address on Base. Payments go straight to it. */
  PAY_TO?: string;
  /** "eip155:84532" (Base Sepolia, test USDC) or "eip155:8453" (Base mainnet). */
  NETWORK?: string;
  /** Optional x402 facilitator. Defaults to the hosted Agent Tollbooth facilitator. */
  FACILITATOR_URL?: string;
  /** Optional D1 database for replay protection shared across instances. */
  DB?: D1Database;
}

export const USDC_BY_NETWORK: Record<string, string> = {
  'eip155:8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'eip155:84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

const BURN_ADDRESSES = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
]);

export const MCP_PATH = '/mcp';
export const REST_PATH = '/api/text-stats';

export type ResolvedConfig =
  | { ok: true; mode: 'sandbox' | 'x402'; network: string; payTo: string; tollbooth: TollboothConfig }
  | { ok: false; problem: string; fix: string };

/** Highest tool price: what an unknown tool name is challenged at (fail closed, refunded on error). */
function maxToolPriceUsd(): number {
  return TOOLS.reduce((max, t) => Math.max(max, t.priceUsd), 0);
}

export function resolveConfig(env: Env): ResolvedConfig {
  const mode = (env.TOLLBOOTH_MODE ?? 'sandbox').trim().toLowerCase();
  if (mode !== 'sandbox' && mode !== 'x402') {
    return {
      ok: false,
      problem: `TOLLBOOTH_MODE is "${env.TOLLBOOTH_MODE}".`,
      fix: 'Set TOLLBOOTH_MODE to "sandbox" or "x402" in wrangler.jsonc.',
    };
  }

  const network = (env.NETWORK ?? 'eip155:84532').trim();
  const asset = USDC_BY_NETWORK[network];
  if (!asset) {
    return {
      ok: false,
      problem: `NETWORK "${network}" is not supported.`,
      fix: 'Use "eip155:84532" (Base Sepolia) or "eip155:8453" (Base mainnet).',
    };
  }

  const payTo = (env.PAY_TO ?? '').trim();
  const payToValid = /^0x[0-9a-fA-F]{40}$/.test(payTo) && !BURN_ADDRESSES.has(payTo.toLowerCase());
  if (mode === 'x402' && !payToValid) {
    return {
      ok: false,
      problem: payTo ? `PAY_TO "${payTo}" is not a usable wallet address.` : 'PAY_TO is not set.',
      fix: 'Set PAY_TO in wrangler.jsonc to your own wallet address on Base (0x followed by 40 hex characters), then deploy again.',
    };
  }

  const mcpToolPricesUsd = Object.fromEntries(TOOLS.map((t) => [t.name, t.priceUsd]));
  const textStatsPrice = TOOLS.find((t) => t.name === 'text_stats')?.priceUsd ?? maxToolPriceUsd();

  const routes: TollboothRouteConfig[] = [
    {
      pattern: MCP_PATH,
      method: 'POST',
      priceUsd: maxToolPriceUsd(),
      mcpToolPricesUsd,
      description: 'MCP tool call',
      mimeType: 'application/json',
    },
    {
      pattern: REST_PATH,
      method: 'POST',
      priceUsd: textStatsPrice,
      description: 'Text statistics',
      mimeType: 'application/json',
    },
  ];

  const tollbooth: TollboothConfig = {
    mode,
    payTo: payToValid ? payTo : undefined,
    network,
    asset,
    routes,
    ...(env.FACILITATOR_URL ? { facilitatorUrl: env.FACILITATOR_URL } : {}),
    ...(env.DB ? { nonceStore: new D1NonceStore(env.DB) } : {}),
  };

  return { ok: true, mode, network, payTo, tollbooth };
}
