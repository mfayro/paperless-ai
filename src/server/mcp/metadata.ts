import type { IncomingHttpHeaders } from 'node:http';
import { PROTOCOL_VERSIONS, RPC, type RpcResponse } from './protocol.js';

export const PER_REQUEST_VERSION = '2026-07-28';
export const SUPPORTED = [PER_REQUEST_VERSION, ...PROTOCOL_VERSIONS];
const key = 'io.modelcontextprotocol/protocolVersion';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function matchesName(header: unknown, value: unknown): boolean {
  if (typeof header !== 'string' || typeof value !== 'string') return false;
  if (header.startsWith('=?base64?') && header.endsWith('?='))
    return header.slice(9, -2) === Buffer.from(value, 'utf8').toString('base64');
  return /^[\x20-\x7e]+$/.test(header) && header === value;
}

function metaOf(body: unknown) {
  return record(body) && record(body.params) && record(body.params._meta) ? body.params._meta : {};
}

// Validate before dispatch, including on requests that would otherwise enter the legacy batch path.
export function checkMetadata(headers: IncomingHttpHeaders, body: unknown): RpcResponse | undefined {
  const version = headers['mcp-protocol-version'];
  const msg = record(body) ? body : {};
  const id = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isSafeInteger(msg.id)) ? msg.id : null;
  const fail = (code: number, message: string, data?: unknown): RpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data ? { data } : {}) },
  });
  const mismatch = () => fail(-32020, 'MCP header mismatch');
  if (Array.isArray(body) && body.some((item) => key in metaOf(item))) return mismatch();
  const meta = metaOf(body);
  if (key in meta && meta[key] !== version) return mismatch();
  if (version === undefined || (PROTOCOL_VERSIONS as readonly string[]).includes(String(version))) return;
  if (version !== PER_REQUEST_VERSION)
    return fail(-32022, 'Unsupported protocol version', { requested: version, supported: SUPPORTED });
  if (!record(body) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || ('id' in msg && id === null))
    return fail(RPC.invalidRequest, 'Expected one JSON-RPC request or notification');
  if (headers['mcp-method'] !== msg.method) return mismatch();
  if (!('id' in msg)) return;
  if (!record(msg.params) || !(key in meta) || !record(meta['io.modelcontextprotocol/clientCapabilities']))
    return fail(RPC.invalidParams, 'Missing or invalid request metadata');
  const field = msg.method === 'resources/read' ? 'uri' : ['tools/call', 'prompts/get'].includes(msg.method) ? 'name' : null;
  if (field ? !matchesName(headers['mcp-name'], msg.params[field]) : headers['mcp-name'] !== undefined) return mismatch();
}
