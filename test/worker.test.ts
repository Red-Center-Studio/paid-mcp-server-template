import { createSandboxX402Header } from '@redcenterstudio/agent-tollbooth-edge';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { assertPublicHttpUrl, ToolInputError } from '../src/tools';

const SANDBOX: Env = { TOLLBOOTH_MODE: 'sandbox', NETWORK: 'eip155:84532', PAY_TO: '' };
const WALLET = '0x1111111111111111111111111111111111111111';

const ctx = {
  waitUntil(_p: Promise<unknown>) {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

function rpc(method: string, params?: unknown, id: number | null = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
}

function post(path: string, body: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://example.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

function pay(priceUsd: number, network = 'eip155:84532', payTo?: string): Record<string, string> {
  return { 'PAYMENT-SIGNATURE': createSandboxX402Header({ priceUsd, network, ...(payTo ? { payTo } : {}) }) };
}

async function call(req: Request, env: Env = SANDBOX): Promise<Response> {
  return worker.fetch(req, env, ctx);
}

describe('free MCP methods', () => {
  it('initialize answers without payment', async () => {
    const res = await call(post('/mcp', rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { protocolVersion: string; capabilities: { tools: unknown } } };
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.capabilities.tools).toBeDefined();
  });

  it('tools/list shows every tool with its price', async () => {
    const res = await call(post('/mcp', rpc('tools/list')));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string; _meta: Record<string, unknown> }[] } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['ping', 'text_stats', 'fetch_title']));
    expect(body.result.tools.find((t) => t.name === 'text_stats')?._meta['x402/priceUsd']).toBe(0.001);
  });

  it('a free tool call needs no payment', async () => {
    const res = await call(post('/mcp', rpc('tools/call', { name: 'ping', arguments: {} })));
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
  });

  it('a notification gets 202', async () => {
    const res = await call(post('/mcp', rpc('notifications/initialized', undefined, null)));
    expect(res.status).toBe(202);
  });

  it('unknown methods return a JSON-RPC error', async () => {
    const res = await call(post('/mcp', rpc('resources/list')));
    const body = (await res.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32601);
  });
});

describe('paid MCP tool calls', () => {
  const textCall = rpc('tools/call', { name: 'text_stats', arguments: { text: 'Hello agent world. Second sentence.' } });

  it('asks for payment with 402 and a PAYMENT-REQUIRED header', async () => {
    const res = await call(post('/mcp', textCall));
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
  });

  it('runs the tool once paid and returns a settlement receipt', async () => {
    const res = await call(post('/mcp', textCall, pay(0.001)));
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
    const body = (await res.json()) as { result: { structuredContent: { words: number }; isError: boolean } };
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.words).toBe(5);
  });

  it('rejects a payment that is too small', async () => {
    const fetchCall = rpc('tools/call', { name: 'fetch_title', arguments: { url: 'https://example.com' } });
    const res = await call(post('/mcp', fetchCall, pay(0.001)));
    expect(res.status).toBe(402);
  });

  it('does not charge when the tool fails on bad input', async () => {
    const bad = rpc('tools/call', { name: 'text_stats', arguments: { text: '' } });
    const res = await call(post('/mcp', bad, pay(0.001)));
    expect(res.status).toBe(400);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    const body = (await res.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32602);
  });

  it('does not charge for an unknown tool', async () => {
    const res = await call(post('/mcp', rpc('tools/call', { name: 'nope', arguments: {} }), pay(0.01)));
    expect(res.status).toBe(400);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
  });

  it('refuses a replayed payment', async () => {
    const headers = pay(0.001);
    const first = await call(post('/mcp', textCall, headers));
    expect(first.status).toBe(200);
    const second = await call(post('/mcp', textCall, headers));
    expect(second.status).toBe(402);
  });
});

describe('plain HTTP route', () => {
  it('asks for payment, then answers once paid', async () => {
    const body = JSON.stringify({ text: 'one two three' });
    expect((await call(post('/api/text-stats', body))).status).toBe(402);
    const res = await call(post('/api/text-stats', body, pay(0.001)));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { words: number }).words).toBe(3);
  });
});

describe('configuration safety', () => {
  it('x402 mode without PAY_TO refuses paid routes with 503', async () => {
    const res = await call(post('/mcp', rpc('tools/list')), { TOLLBOOTH_MODE: 'x402', NETWORK: 'eip155:84532', PAY_TO: '' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('server_not_configured');
  });

  it('x402 mode with a burn address refuses with 503', async () => {
    const env = { TOLLBOOTH_MODE: 'x402', NETWORK: 'eip155:84532', PAY_TO: '0x000000000000000000000000000000000000dEaD' };
    expect((await call(post('/mcp', rpc('tools/list')), env)).status).toBe(503);
  });

  it('an unsupported network refuses with 503', async () => {
    const env = { TOLLBOOTH_MODE: 'sandbox', NETWORK: 'eip155:1' };
    expect((await call(post('/mcp', rpc('tools/list')), env)).status).toBe(503);
  });

  it('a typo in the mode refuses with 503', async () => {
    expect((await call(post('/mcp', rpc('tools/list')), { TOLLBOOTH_MODE: 'live' })).status).toBe(503);
  });

  it('x402 mode with a real wallet asks for payment to that wallet', async () => {
    const env = { TOLLBOOTH_MODE: 'x402', NETWORK: 'eip155:84532', PAY_TO: WALLET };
    const res = await call(post('/mcp', rpc('tools/call', { name: 'text_stats', arguments: { text: 'hi' } })), env);
    expect(res.status).toBe(402);
    const required = JSON.parse(atob(res.headers.get('PAYMENT-REQUIRED') as string)) as {
      accepts: { payTo: string; network: string; asset: string }[];
    };
    const accept = required.accepts[0];
    expect(accept?.payTo.toLowerCase()).toBe(WALLET);
    expect(accept?.network).toBe('eip155:84532');
    expect(accept?.asset).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  });
});

describe('pages', () => {
  it('/health reports the mode', async () => {
    const res = await call(new Request('https://example.test/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: 'sandbox' });
  });

  it('/health is 503 when misconfigured', async () => {
    const res = await call(new Request('https://example.test/health'), { TOLLBOOTH_MODE: 'x402' });
    expect(res.status).toBe(503);
  });

  it('the home page lists tools and warns about sandbox mode', async () => {
    const res = await call(new Request('https://example.test/'));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Sandbox mode');
    expect(html).toContain('fetch_title');
    expect(html).toContain('https://example.test/mcp');
  });
});

describe('fetch_title URL guard', () => {
  const blocked = [
    'http://localhost/',
    'http://127.0.0.1/',
    'http://10.0.0.5/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://printer.local/',
    'http://intranet/',
    'file:///etc/passwd',
    'https://user:pass@example.com/',
  ];
  for (const url of blocked) {
    it(`blocks ${url}`, () => {
      expect(() => assertPublicHttpUrl(url)).toThrow(ToolInputError);
    });
  }

  it('allows a public https URL', () => {
    expect(assertPublicHttpUrl('https://example.com/page').hostname).toBe('example.com');
  });
});
