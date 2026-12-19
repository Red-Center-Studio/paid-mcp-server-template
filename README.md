# Paid MCP server template for Cloudflare Workers

Charge AI agents per tool call. This is a working [Model Context Protocol](https://modelcontextprotocol.io) server on Cloudflare Workers where some tools are free and some cost a fraction of a cent, paid in USDC with [x402](https://www.x402.org) (HTTP 402). Payments go straight to your own wallet.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Red-Center-Studio/paid-mcp-server-template)

It starts in **sandbox mode**: payments are simulated, no wallet or keys needed, so you can see the whole flow before any money moves.

## What you get

- A stateless MCP server (Streamable HTTP, JSON responses) at `/mcp`.
- Three example tools: `ping` (free), `text_stats` ($0.001) and `fetch_title` ($0.01, with a guard against fetching private addresses).
- Per-tool prices. Connecting, `tools/list` and free tools never ask for payment. Only paid `tools/call` requests get a `402 Payment Required`.
- No charge on failure. If a tool throws or returns an error, the payment is released and nothing settles.
- Replay protection. Each payment nonce is used once (in memory by default, or in D1 across all instances).
- Safe defaults. Switching to real payments without a valid wallet address makes paid routes refuse with `503` instead of running for free or paying the wrong address.
- A plain HTTP example route (`POST /api/text-stats`) to show the same gate works for any API, not just MCP.
- Tests for all of the above (`npm test`).

Payments are handled by [`@redcenterstudio/agent-tollbooth-edge`](https://www.npmjs.com/package/@redcenterstudio/agent-tollbooth-edge), a zero-dependency x402 middleware.

## Quick start

```bash
npm install
npm test
npm run dev
```

Then, in another terminal:

```bash
# Free: list the tools and their prices
curl -s localhost:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Paid: answers 402 with a PAYMENT-REQUIRED header describing what to pay
curl -si localhost:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"text_stats","arguments":{"text":"Hello agents"}}}'
```

Open `http://localhost:8787/` to see the server's status page.

To connect an MCP client, point it at `https://<your-worker>.workers.dev/mcp`. Clients that support x402 pay and retry by themselves.

## Add a tool

Tools live in [`src/tools.ts`](src/tools.ts). Add an entry to `TOOLS`:

```ts
{
  name: 'word_count',
  title: 'Word count',
  description: 'Counts the words in a text.',
  priceUsd: 0.002,            // 0 makes it free
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  async handler(args) {
    const text = requireString(args, 'text', 100_000);
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    return { content: [{ type: 'text', text: `${words} words` }], structuredContent: { words } };
  },
}
```

The price is picked up everywhere automatically: the 402 challenge, `tools/list` and the status page.

Throw `ToolInputError` for bad input (answers 400) and `ToolUpstreamError` when something you depend on fails (answers 502). Neither is charged.

## Go live

1. **Get a wallet address on Base** that you control. Only the public address goes in the config. Never put a private key or recovery phrase in this project.
2. **Test with test money first.** In `wrangler.jsonc` set:
   ```jsonc
   "TOLLBOOTH_MODE": "x402",
   "PAY_TO": "0xYourWalletAddress",
   "NETWORK": "eip155:84532"   // Base Sepolia, test USDC
   ```
   Deploy with `npm run deploy` and make a paid call from an x402 client using Sepolia test USDC. Check `/health` reports `"mode":"x402"`.
3. **Switch to Base mainnet** by setting `NETWORK` to `eip155:8453` and deploying again. Payments then settle in real USDC to `PAY_TO`.

Settlement runs through an x402 facilitator. By default this is the hosted [Agent Tollbooth](https://tollbooth.redcenterstudio.com/pay) facilitator: Base Sepolia settlement is free, and Base mainnet settlement needs a pass ([see the options](https://tollbooth.redcenterstudio.com/pay#prices)). To use your own or another x402 facilitator, set `FACILITATOR_URL`. Either way the USDC goes directly to your wallet.

## Replay protection across instances (optional)

Without a database, used payment nonces are kept in memory per Worker instance. The on-chain transfer itself can only settle once, so this is safe, but a D1 table stops a replay before your tool runs on another instance:

```bash
npx wrangler d1 create paid-mcp-nonces
```

Uncomment the `d1_databases` block in `wrangler.jsonc`, paste the `database_id`, then:

```bash
npx wrangler d1 migrations apply paid-mcp-nonces --remote
npm run deploy
```

## Best practice

- **Price per unit of real cost or value.** Cheap, deterministic tools work well at $0.001 to $0.01. Tools that call paid APIs should cost at least their upstream cost plus margin.
- **Keep discovery free.** Agents decide whether to pay from `tools/list`. Put the price and what the agent gets in the description (the template does this for you).
- **Fail loudly, never charge for failures.** Return an error status for anything that did not deliver value. The middleware releases the payment for any response with status 400 or above.
- **Validate input before doing paid work** and cap sizes, so a malformed call costs you nothing.
- **Never fetch arbitrary URLs without a guard.** Copy `assertPublicHttpUrl` for any tool that fetches a user-supplied URL.
- **Start on Base Sepolia.** Move to mainnet only after a full paid round trip works.
- **Watch your logs.** Observability is on in `wrangler.jsonc`; 402s that never come back paid tell you where a price is too high.

## Project layout

```
src/index.ts    Worker entry: status page, /health, config checks, payment gate
src/config.ts   Reads wrangler vars, validates them, builds the payment config
src/mcp.ts      Minimal MCP JSON-RPC server (initialize, ping, tools/list, tools/call)
src/tools.ts    Your tools and their prices
test/           Vitest tests for the paid and free paths
migrations/     Optional D1 table for replay protection
```

## Want it built for you?

[Red Center Studio](https://redcenterstudio.com/charge-for-your-mcp-server/) can add paid tools to an existing API or MCP server. Ask for a [free quote](https://redcenterstudio.com/start/?package=Free%20quote).

## License

MIT
