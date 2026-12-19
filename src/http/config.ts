/**
 * HTTP transport configuration, read from environment variables.
 *
 * Pure (takes an env object, touches nothing global) so it can be unit tested.
 * All auth settings are mandatory: HTTP mode must never run unauthenticated.
 */

export const ENV_TRANSPORT = 'OF_MCP_TRANSPORT';
export const ENV_HTTP_HOST = 'OF_MCP_HTTP_HOST';
export const ENV_HTTP_PORT = 'OF_MCP_HTTP_PORT';
export const ENV_HTTP_PATH = 'OF_MCP_HTTP_PATH';
export const ENV_AUTH_ISSUER = 'OF_MCP_AUTH_ISSUER';
export const ENV_AUTH_AUDIENCE = 'OF_MCP_AUTH_AUDIENCE';
export const ENV_AUTH_JWKS_URL = 'OF_MCP_AUTH_JWKS_URL';
export const ENV_AUTH_HEADER = 'OF_MCP_AUTH_HEADER';

export const HTTP_FLAG = '--http';
const TRANSPORT_HTTP = 'http';
const TRANSPORT_STDIO = 'stdio';
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', '[::1]', 'localhost'];

// Loopback by default: the server is meant to sit behind a TLS tunnel, never
// directly on a public interface.
export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 8765;
export const DEFAULT_HTTP_PATH = '/mcp';
const MAX_TCP_PORT = 65535;

export interface HttpConfig {
  host: string;
  /** 0 asks the OS for a free port (used by tests). */
  port: number;
  path: string;
  issuer: string;
  audience: string;
  jwksUrl: string;
  /** Lower-cased header carrying the token. `authorization` means "Bearer <token>". */
  tokenHeader: string;
}

/** Raised for any invalid or incomplete HTTP configuration. */
export class HttpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HttpConfigError';
  }
}

type Env = Record<string, string | undefined>;

/** True for loopback bind addresses / hostnames. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase());
}

/**
 * True when the user opted in to HTTP via OF_MCP_TRANSPORT=http or the --http flag.
 * An unrecognised OF_MCP_TRANSPORT value throws rather than silently falling
 * back to stdio, since a typo there would otherwise hide an intended HTTP setup.
 */
export function isHttpMode(env: Env, argv: string[]): boolean {
  const raw = env[ENV_TRANSPORT]?.trim().toLowerCase();
  if (raw && raw !== TRANSPORT_HTTP && raw !== TRANSPORT_STDIO) {
    throw new HttpConfigError(`${ENV_TRANSPORT} must be "${TRANSPORT_STDIO}" or "${TRANSPORT_HTTP}", got "${raw}"`);
  }
  // Typos like --HTTP or --http=true must not silently fall through to stdio.
  const badFlag = argv.find((a) => a.toLowerCase().startsWith(HTTP_FLAG) && a !== HTTP_FLAG);
  if (badFlag) {
    throw new HttpConfigError(`Unrecognised argument "${badFlag}"; the flag is exactly ${HTTP_FLAG}`);
  }
  if (raw === TRANSPORT_STDIO && argv.includes(HTTP_FLAG)) {
    throw new HttpConfigError(`${ENV_TRANSPORT}=${TRANSPORT_STDIO} conflicts with ${HTTP_FLAG}; use one or the other`);
  }
  return raw === TRANSPORT_HTTP || argv.includes(HTTP_FLAG);
}

/**
 * Build the HTTP config, throwing HttpConfigError if any required auth setting
 * is missing or malformed.
 */
export function loadHttpConfig(env: Env): HttpConfig {
  const required = [ENV_AUTH_ISSUER, ENV_AUTH_AUDIENCE, ENV_AUTH_JWKS_URL, ENV_AUTH_HEADER];
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new HttpConfigError(
      `HTTP mode requires token validation settings; missing: ${missing.join(', ')}. ` +
        'Refusing to start without authentication.'
    );
  }

  const jwksUrl = env[ENV_AUTH_JWKS_URL]!.trim();
  let jwks: URL;
  try {
    jwks = new URL(jwksUrl);
  } catch {
    throw new HttpConfigError(`${ENV_AUTH_JWKS_URL} is not a valid URL`);
  }
  // undici echoes the URL (credentials included) in its network errors, which
  // we log on every failed request.
  if (jwks.username || jwks.password) {
    throw new HttpConfigError(`${ENV_AUTH_JWKS_URL} must not contain credentials`);
  }
  // Signing keys fetched over plain HTTP could be swapped by a network attacker,
  // which would defeat the whole check. Loopback http is allowed for local testing.
  const httpOk = jwks.protocol === 'http:' && isLoopbackHost(jwks.hostname);
  if (jwks.protocol !== 'https:' && !httpOk) {
    throw new HttpConfigError(`${ENV_AUTH_JWKS_URL} must be an https URL (http is allowed only for loopback hosts)`);
  }

  const portText = env[ENV_HTTP_PORT]?.trim();
  const port = portText === undefined || portText === '' ? DEFAULT_HTTP_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > MAX_TCP_PORT) {
    throw new HttpConfigError(`${ENV_HTTP_PORT} must be an integer between 0 and ${MAX_TCP_PORT}`);
  }

  const path = env[ENV_HTTP_PATH]?.trim() || DEFAULT_HTTP_PATH;
  if (!path.startsWith('/')) {
    throw new HttpConfigError(`${ENV_HTTP_PATH} must start with "/"`);
  }

  return {
    host: env[ENV_HTTP_HOST]?.trim() || DEFAULT_HTTP_HOST,
    port,
    path,
    issuer: env[ENV_AUTH_ISSUER]!.trim(),
    audience: env[ENV_AUTH_AUDIENCE]!.trim(),
    jwksUrl,
    tokenHeader: env[ENV_AUTH_HEADER]!.trim().toLowerCase(),
  };
}
