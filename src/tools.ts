/**
 * Your tools live here. Each tool has a name, a price in US dollars (paid in USDC) and a handler.
 * A price of 0 makes the tool free. Prices are read from this file only: the payment middleware,
 * tools/list and the home page all use them, so change a price here and nowhere else.
 */

export interface ToolResult {
  /** Text the agent reads. */
  text: string;
  /** Optional machine-readable copy of the same result. */
  structured?: Record<string, unknown>;
}

export class ToolInputError extends Error {}
export class ToolUpstreamError extends Error {}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  priceUsd: number;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

const MAX_TEXT_CHARS = 100_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_HTML_BYTES = 256 * 1024;

export function requireString(args: Record<string, unknown>, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError(`"${key}" must be a non-empty string.`);
  }
  if (value.length > max) {
    throw new ToolInputError(`"${key}" is longer than ${max} characters.`);
  }
  return value;
}

export function textStats(text: string): Record<string, number> {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const sentences = text.split(/[.!?]+(?:\s|$)/).filter((s) => s.trim() !== '').length;
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim() !== '').length;
  return {
    characters: text.length,
    words,
    sentences,
    paragraphs,
    readingTimeSeconds: Math.ceil((words / 238) * 60),
  };
}

/** Blocks URLs that point at the server itself or at private networks. */
export function assertPublicHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolInputError('"url" is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ToolInputError('Only http and https URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new ToolInputError('URLs with a user name or password are not allowed.');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const isIpv6 = host.includes(':');
  if (
    isIpv4 ||
    isIpv6 ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !host.includes('.')
  ) {
    throw new ToolInputError('Use a public host name, not an IP address or a local name.');
  }
  return url;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, merged.byteLength - offset);
    merged.set(slice, offset);
    offset += slice.byteLength;
    if (offset >= merged.byteLength) break;
  }
  return new TextDecoder().decode(merged);
}

export const TOOLS: ToolDefinition[] = [
  {
    name: 'ping',
    title: 'Ping',
    description: 'Checks that the server is up. Free.',
    priceUsd: 0,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      const now = new Date().toISOString();
      return { text: `pong ${now}`, structured: { ok: true, time: now } };
    },
  },
  {
    name: 'text_stats',
    title: 'Text statistics',
    description: 'Counts characters, words, sentences and paragraphs in a text and estimates reading time.',
    priceUsd: 0.001,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The text to measure.', maxLength: MAX_TEXT_CHARS } },
      required: ['text'],
      additionalProperties: false,
    },
    async handler(args) {
      const stats = textStats(requireString(args, 'text', MAX_TEXT_CHARS));
      return {
        text: `${stats.words} words, ${stats.sentences} sentences, about ${stats.readingTimeSeconds} seconds to read.`,
        structured: stats,
      };
    },
  },
  {
    name: 'fetch_title',
    title: 'Page title',
    description: 'Fetches a public web page and returns its HTTP status, title and meta description.',
    priceUsd: 0.01,
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'A public http or https URL.', maxLength: 2048 } },
      required: ['url'],
      additionalProperties: false,
    },
    async handler(args) {
      const url = assertPublicHttpUrl(requireString(args, 'url', 2048));
      let res: Response;
      try {
        res = await fetch(url.toString(), {
          redirect: 'follow',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'paid-mcp-server-template/1.0' },
        });
      } catch (err) {
        const reason = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'could not be reached';
        throw new ToolUpstreamError(`${url.hostname} ${reason}.`);
      }
      const html = await readCapped(res, MAX_HTML_BYTES);
      const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
      const description = decodeEntities(
        /<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ??
          /<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i.exec(html)?.[1] ??
          '',
      );
      const result = { url: res.url || url.toString(), status: res.status, title, description };
      return {
        text: `${result.status} ${result.title || '(no title)'}${result.description ? ` - ${result.description}` : ''}`,
        structured: result,
      };
    },
  },
];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((t) => t.name === name);
}

export function formatUsd(priceUsd: number): string {
  if (priceUsd === 0) return 'free';
  return `$${priceUsd.toFixed(priceUsd < 0.01 ? 4 : 2).replace(/0+$/, '').replace(/\.$/, '')} USDC`;
}
