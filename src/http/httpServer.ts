/**
 * Streamable HTTP transport, stateless.
 *
 * Stateless (no Mcp-Session-Id) because every of-mcp tool is a self-contained
 * request/response against OmniFocus: there is no per-client state, no
 * server-initiated notifications, and a stateless server survives restarts and
 * needs no session cleanup. Each POST gets a fresh McpServer + transport.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isLoopbackHost, type HttpConfig } from './config.js';
import type { TokenVerifier } from './auth.js';
import { logger } from '../utils/logger.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_METHOD = 'POST';

// Node's defaults (300 s request, 60 s headers) let a client that declares a
// large Content-Length and then sends nothing hold a socket for minutes.
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 10_000;
const TIMEOUT_CHECK_INTERVAL_MS = 5_000;

/** Internal knob so tests can exercise the timeouts quickly; not user-configurable. */
export interface HttpServerTimeouts {
  requestMs: number;
  headersMs: number;
  checkIntervalMs: number;
}
const DEFAULT_TIMEOUTS: HttpServerTimeouts = {
  requestMs: REQUEST_TIMEOUT_MS,
  headersMs: HEADERS_TIMEOUT_MS,
  checkIntervalMs: TIMEOUT_CHECK_INTERVAL_MS,
};

class BodyTooLargeError extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Start listening. Resolves once bound; the returned server can be closed by
 * the caller (tests do).
 */
export function startHttpServer(
  config: HttpConfig,
  createMcpServer: () => McpServer,
  verifyToken: TokenVerifier,
  timeouts: HttpServerTimeouts = DEFAULT_TIMEOUTS
): Promise<Server> {
  if (!isLoopbackHost(config.host)) {
    logger.warn(`Binding to non-loopback address ${config.host}: keep this behind a TLS tunnel, never plain HTTP on a public interface`);
  }
  const server = createHttpServer(
    {
      requestTimeout: timeouts.requestMs,
      headersTimeout: timeouts.headersMs,
      connectionsCheckingInterval: timeouts.checkIntervalMs,
    },
    (req, res) => {
      handle(req, res).catch((err: unknown) => {
        logger.error('Unhandled HTTP error', { error: (err as Error).message });
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal Server Error' });
        else res.end();
      });
    }
  );

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Path check first so unknown paths reveal nothing (not even 401).
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname !== config.path) {
      // Close for the same reason as the 401 below: the body is never read.
      sendJson(res, 404, { error: 'Not Found' }, { Connection: 'close' });
      return;
    }

    // Auth before method/body handling: nothing is parsed for unauthenticated callers.
    const headerValue = req.headers[config.tokenHeader];
    const token = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (!(await verifyToken(token))) {
      // Close so an unauthenticated client can't make us drain an arbitrary
      // body (we never read it) on a kept-alive socket.
      sendJson(res, 401, { error: 'Unauthorized' }, { Connection: 'close' });
      return;
    }

    if (req.method !== ALLOWED_METHOD) {
      // Stateless: no standalone SSE stream (GET) and no session to end (DELETE).
      sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: ALLOWED_METHOD });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const tooLarge = err instanceof BodyTooLargeError;
      // Close after a 413: the rest of the oversized body is unread, so reusing
      // the keep-alive socket would reset the client's next request.
      sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'Payload Too Large' : 'Invalid JSON body' },
        tooLarge ? { Connection: 'close' } : {});
      return;
    }

    const mcpServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : config.port;
      logger.info(`HTTP transport listening on http://${config.host}:${boundPort}${config.path}`);
      resolve(server);
    });
  });
}
