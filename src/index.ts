import { withTollbooth } from '@redcenterstudio/agent-tollbooth-edge';
import { type Env, MCP_PATH, REST_PATH, resolveConfig } from './config';
import { SERVER_INFO, handleMcp } from './mcp';
import { TOOLS, ToolInputError, formatUsd, textStats } from './tools';

export type { Env } from './config';

const MAX_REST_BODY_CHARS = 100_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

async function handleTextStats(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json', message: 'Send {"text": "..."} as JSON.' }, 400);
  }
  const text = (body as { text?: unknown } | null)?.text;
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_REST_BODY_CHARS) {
    return json({ error: 'invalid_text', message: `"text" must be a non-empty string of at most ${MAX_REST_BODY_CHARS} characters.` }, 400);
  }
  return json(textStats(text));
}

/** The app behind the tollbooth. Only requests that paid (or need no payment) reach it. */
async function app(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === MCP_PATH) return handleMcp(request);
  if (url.pathname === REST_PATH) {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    try {
      return await handleTextStats(request);
    } catch (err) {
      if (err instanceof ToolInputError) return json({ error: 'invalid_input', message: err.message }, 400);
      throw err;
    }
  }
  return json({ error: 'not_found' }, 404);
}

const gated = withTollbooth<Env>((env) => {
  const resolved = resolveConfig(env);
  // index.ts checks the config before calling gated.fetch, so this only guards against misuse.
  if (!resolved.ok) throw new Error(resolved.problem);
  return resolved.tollbooth;
}, app);

function homePage(env: Env, origin: string): Response {
  const resolved = resolveConfig(env);
  const banner = !resolved.ok
    ? `<p class="warn"><strong>Not ready:</strong> ${escapeHtml(resolved.problem)} ${escapeHtml(resolved.fix)}</p>`
    : resolved.mode === 'sandbox'
      ? '<p class="warn"><strong>Sandbox mode.</strong> Payments are simulated and no money moves. Set TOLLBOOTH_MODE to "x402" and PAY_TO to your wallet to take real USDC.</p>'
      : `<p class="ok">Live: paid calls settle in USDC on ${resolved.network === 'eip155:8453' ? 'Base' : 'Base Sepolia (test USDC)'} to ${escapeHtml(resolved.payTo)}.</p>`;
  const rows = TOOLS.map(
    (t) => `<tr><td><code>${escapeHtml(t.name)}</code></td><td>${escapeHtml(t.description)}</td><td>${escapeHtml(formatUsd(t.priceUsd))}</td></tr>`,
  ).join('');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(SERVER_INFO.name)}</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#111}
code{font:14px ui-monospace,monospace;background:#f3f3f3;padding:.1rem .3rem;border-radius:4px}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.45rem;border-bottom:1px solid #ddd;vertical-align:top}
.warn{background:#fff4e5;border:1px solid #f0b46a;padding:.75rem;border-radius:8px}
.ok{background:#eaf7ee;border:1px solid #7cc28f;padding:.75rem;border-radius:8px}
</style></head><body>
<h1>Paid MCP server</h1>
${banner}
<p>MCP endpoint: <code>${escapeHtml(origin)}${MCP_PATH}</code> (Streamable HTTP, POST).</p>
<p>Connecting, listing tools and free tools cost nothing. A paid tool call answers <code>402 Payment Required</code> with x402 payment details; the agent pays and retries. Calls that fail are not charged.</p>
<table><thead><tr><th>Tool</th><th>What it does</th><th>Price per call</th></tr></thead><tbody>${rows}</tbody></table>
<p>Plain HTTP example: <code>POST ${REST_PATH}</code> with <code>{"text":"..."}</code>, priced like <code>text_stats</code>.</p>
</body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      const resolved = resolveConfig(env);
      return json({ ok: resolved.ok, mode: resolved.ok ? resolved.mode : null }, resolved.ok ? 200 : 503);
    }
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return homePage(env, url.origin);
    }

    const resolved = resolveConfig(env);
    if (!resolved.ok && (url.pathname === MCP_PATH || url.pathname === REST_PATH)) {
      // Refuse to run rather than serve paid work for free or send payments to the wrong place.
      return json({ error: 'server_not_configured', message: resolved.problem, fix: resolved.fix }, 503);
    }

    return gated.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
