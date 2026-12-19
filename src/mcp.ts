/**
 * A small, stateless MCP server over Streamable HTTP (JSON responses, no sessions).
 * It speaks just enough of the protocol for tools: initialize, ping, tools/list and tools/call.
 *
 * Failed tool calls answer with an HTTP error status. The payment middleware only settles a
 * payment when the response status is below 400, so an agent is never charged for a failure.
 */
import { TOOLS, ToolInputError, ToolUpstreamError, findTool, formatUsd } from './tools';

export const SERVER_INFO = { name: 'paid-mcp-server-template', version: '1.0.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0] as string;

type JsonRpcId = string | number;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId | null;
  method: string;
  params?: Record<string, unknown>;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return json({ jsonrpc: '2.0', id, result });
}

function rpcError(id: JsonRpcId | null, code: number, message: string, status: number): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status);
}

export function toolsListPayload() {
  return {
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.priceUsd > 0 ? `${t.description} Costs ${formatUsd(t.priceUsd)} per call, paid with x402.` : t.description,
      inputSchema: t.inputSchema,
      _meta: { 'x402/priceUsd': t.priceUsd },
    })),
  };
}

export async function handleMcp(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return json({ error: 'method_not_allowed', message: 'This MCP server answers POST requests only.' }, 405, {
      Allow: 'POST',
    });
  }

  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, -32700, 'Parse error: the body is not valid JSON.', 400);
  }

  if (Array.isArray(message)) {
    return rpcError(null, -32600, 'Batch requests are not supported. Send one request at a time.', 400);
  }
  if (!message || typeof message !== 'object') {
    return rpcError(null, -32600, 'Invalid request.', 400);
  }

  const req = message as Partial<JsonRpcRequest> & { result?: unknown; error?: unknown };

  // Notifications and client responses need no reply.
  if (req.id === undefined || req.id === null) {
    return new Response(null, { status: 202 });
  }
  const id = req.id;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return rpcError(id, -32600, 'Invalid request: expected a JSON-RPC 2.0 request.', 400);
  }

  switch (req.method) {
    case 'initialize': {
      const requested = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Some tools are paid per call with x402 (USDC on Base). A paid call first answers HTTP 402 with payment requirements; retry with a PAYMENT-SIGNATURE header. Failed calls are never charged.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, toolsListPayload());
    case 'tools/call': {
      const name = req.params?.name;
      if (typeof name !== 'string') {
        return rpcError(id, -32602, 'tools/call needs params.name.', 400);
      }
      const tool = findTool(name);
      if (!tool) {
        return rpcError(id, -32602, `Unknown tool "${name}". Call tools/list to see the tools.`, 400);
      }
      const rawArgs = req.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
      try {
        const result = await tool.handler(args);
        return rpcResult(id, {
          content: [{ type: 'text', text: result.text }],
          ...(result.structured ? { structuredContent: result.structured } : {}),
          isError: false,
        });
      } catch (err) {
        if (err instanceof ToolInputError) {
          return rpcError(id, -32602, `Invalid arguments: ${err.message}`, 400);
        }
        if (err instanceof ToolUpstreamError) {
          return rpcError(id, -32603, err.message, 502);
        }
        console.error(`tool ${name} failed`, err);
        return rpcError(id, -32603, 'The tool failed. You were not charged.', 500);
      }
    }
    default:
      return rpcError(id, -32601, `Method "${req.method}" is not supported by this server.`, 404);
  }
}
