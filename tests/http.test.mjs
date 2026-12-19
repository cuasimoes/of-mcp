// Tests for the opt-in HTTP transport (issue #31): config validation, JWT
// validation, and the real HTTP routing on an ephemeral port. They need neither
// OmniFocus nor the network: tokens are signed with a key generated here and
// verified against a local JWKS.
//
// Run via `npm test`, which esbuild-bundles src/http/*.ts to dist/test-build/http/.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { generateKeyPair, exportJWK, createLocalJWKSet, createRemoteJWKSet, SignJWT } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HttpConfigError, isHttpMode, loadHttpConfig } from '../dist/test-build/http/config.mjs';
import { CLOCK_TOLERANCE_SECONDS, createTokenVerifier } from '../dist/test-build/http/auth.mjs';
import { startHttpServer } from '../dist/test-build/http/httpServer.mjs';

const ISSUER = 'https://team.example.cloudflareaccess.com';
const AUDIENCE = 'test-audience-tag';
const TOKEN_HEADER = 'cf-access-jwt-assertion';
const KID = 'test-key';
const MCP_PATH = '/mcp';

const validEnv = {
  OF_MCP_AUTH_ISSUER: ISSUER,
  OF_MCP_AUTH_AUDIENCE: AUDIENCE,
  OF_MCP_AUTH_JWKS_URL: 'https://team.example.cloudflareaccess.com/cdn-cgi/access/certs',
  OF_MCP_AUTH_HEADER: 'Cf-Access-Jwt-Assertion',
  OF_MCP_HTTP_PORT: '0',
};

let signingKey;
let otherKey;
let server;
let baseUrl;

async function sign({ key = signingKey, alg = 'RS256', issuer = ISSUER, audience = AUDIENCE, exp = '5m', nbf } = {}) {
  let jwt = new SignJWT({ sub: 'user@example.com' })
    .setProtectedHeader({ alg, kid: KID })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience);
  if (exp !== null) jwt = jwt.setExpirationTime(exp);
  if (nbf !== undefined) jwt = jwt.setNotBefore(nbf);
  return jwt.sign(key);
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

const initializeBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};

function post(path, token, { header = TOKEN_HEADER, body = initializeBody } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { [header]: token } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };

  const config = loadHttpConfig(validEnv);
  const verify = createTokenVerifier(config, createLocalJWKSet({ keys: [jwk] }));
  server = await startHttpServer(config, () => new McpServer({ name: 'test', version: '0.0.0' }), verify);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

// --- token acceptance / rejection over real HTTP ---------------------------

test('valid token is accepted and reaches the MCP handler', async () => {
  const res = await post(MCP_PATH, await sign());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.result.serverInfo.name, 'test');
});

test('missing token is rejected with 401', async () => {
  const res = await post(MCP_PATH, undefined);
  assert.equal(res.status, 401);
});

test('malformed token is rejected with 401', async () => {
  assert.equal((await post(MCP_PATH, 'not-a-jwt')).status, 401);
});

test('token signed by a different key is rejected', async () => {
  assert.equal((await post(MCP_PATH, await sign({ key: otherKey }))).status, 401);
});

test('expired token is rejected', async () => {
  // Well outside the clock tolerance.
  const token = await sign({ exp: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal((await post(MCP_PATH, token)).status, 401);
});

test('not-yet-valid token is rejected', async () => {
  const token = await sign({ nbf: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal((await post(MCP_PATH, token)).status, 401);
});

test('wrong issuer is rejected', async () => {
  assert.equal((await post(MCP_PATH, await sign({ issuer: 'https://evil.example' }))).status, 401);
});

test('wrong audience is rejected', async () => {
  assert.equal((await post(MCP_PATH, await sign({ audience: 'someone-else' }))).status, 401);
});

test('token without an expiry is rejected', async () => {
  assert.equal((await post(MCP_PATH, await sign({ exp: null }))).status, 401);
});

test('unsigned (alg none) token is rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ iss: ISSUER, aud: AUDIENCE, exp: now + 300 })}.`;
  assert.equal((await post(MCP_PATH, token)).status, 401);
});

test('HS256 token is rejected (algorithm confusion)', async () => {
  const secret = new TextEncoder().encode('a-shared-secret-of-sufficient-length-0123');
  const token = await sign({ key: secret, alg: 'HS256' });
  assert.equal((await post(MCP_PATH, token)).status, 401);
});

test('valid token in the wrong header is rejected', async () => {
  const token = await sign();
  assert.equal((await post(MCP_PATH, token, { header: 'x-some-other-header' })).status, 401);
  assert.equal((await post(MCP_PATH, `Bearer ${token}`, { header: 'authorization' })).status, 401);
});

test('401 body leaks no detail about why', async () => {
  const res = await post(MCP_PATH, await sign({ audience: 'someone-else' }));
  assert.deepEqual(await res.json(), { error: 'Unauthorized' });
});

// --- routing ----------------------------------------------------------------

test('non-MCP path returns 404, even with a valid token', async () => {
  const token = await sign();
  assert.equal((await post('/other', token)).status, 404);
  assert.equal((await post('/', token)).status, 404);
});

test('non-MCP path returns 404 without a token (no auth oracle)', async () => {
  assert.equal((await post('/health', undefined)).status, 404);
});

test('GET on the MCP path is 405 for an authenticated caller', async () => {
  const res = await fetch(`${baseUrl}${MCP_PATH}`, { headers: { [TOKEN_HEADER]: await sign() } });
  assert.equal(res.status, 405);
});

test('invalid JSON body is 400', async () => {
  assert.equal((await post(MCP_PATH, await sign(), { body: '{not json' })).status, 400);
});

// --- Authorization: Bearer header mode ---------------------------------------

test('authorization header mode requires the Bearer scheme', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: 'ES256' };
  const verify = createTokenVerifier(
    { issuer: ISSUER, audience: AUDIENCE, jwksUrl: validEnv.OF_MCP_AUTH_JWKS_URL, tokenHeader: 'authorization' },
    createLocalJWKSet({ keys: [jwk] })
  );
  const token = await sign({ key: privateKey, alg: 'ES256' });
  assert.equal(await verify(`Bearer ${token}`), true);
  assert.equal(await verify(`bearer ${token}`), true);
  assert.equal(await verify(token), false);
  assert.equal(await verify(`Basic ${token}`), false);
  assert.equal(await verify('Bearer '), false);
});

// --- config: refuses to start without complete auth ---------------------------

for (const name of [
  'OF_MCP_AUTH_ISSUER',
  'OF_MCP_AUTH_AUDIENCE',
  'OF_MCP_AUTH_JWKS_URL',
  'OF_MCP_AUTH_HEADER',
]) {
  test(`config refuses to load without ${name}`, () => {
    const env = { ...validEnv, [name]: undefined };
    assert.throws(() => loadHttpConfig(env), (err) => err instanceof HttpConfigError && err.message.includes(name));
    assert.throws(() => loadHttpConfig({ ...validEnv, [name]: '  ' }), HttpConfigError);
  });
}

test('config rejects an invalid JWKS URL, port and path', () => {
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_AUTH_JWKS_URL: 'nope' }), HttpConfigError);
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_HTTP_PORT: 'abc' }), HttpConfigError);
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_HTTP_PORT: '70000' }), HttpConfigError);
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_HTTP_PATH: 'mcp' }), HttpConfigError);
});

test('config defaults to loopback and lower-cases the header name', () => {
  const config = loadHttpConfig({ ...validEnv, OF_MCP_HTTP_PORT: undefined });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8765);
  assert.equal(config.path, '/mcp');
  assert.equal(config.tokenHeader, 'cf-access-jwt-assertion');
});

test('HTTP mode is opt-in via env or flag; stdio is the default', () => {
  assert.equal(isHttpMode({}, []), false);
  assert.equal(isHttpMode({ OF_MCP_TRANSPORT: 'stdio' }, []), false);
  assert.equal(isHttpMode({ OF_MCP_TRANSPORT: 'http' }, []), true);
  assert.equal(isHttpMode({}, ['--http']), true);
});

// --- process level: the real entrypoint refuses to start --------------------

test('server entrypoint exits non-zero in HTTP mode with incomplete auth config', () => {
  // Strip every OF_MCP_ variable so the host environment cannot complete the config.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_MCP_')));
  const result = spawnSync(process.execPath, ['dist/server-test.mjs', '--http'], {
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to start without authentication/);
});

test('HS256 is rejected even if the JWKS publishes a symmetric key', async () => {
  // Note: jose's JWKS resolver itself ignores oct keys, so this passes even with
  // the allow-list removed (mutation-checked); the allow-list is defence in depth.
  const secret = new TextEncoder().encode('a-shared-secret-of-sufficient-length-0123');
  const octJwk = { kty: 'oct', k: Buffer.from(secret).toString('base64url'), kid: 'sym', alg: 'HS256' };
  const verify = createTokenVerifier(
    { issuer: ISSUER, audience: AUDIENCE, jwksUrl: validEnv.OF_MCP_AUTH_JWKS_URL, tokenHeader: TOKEN_HEADER },
    createLocalJWKSet({ keys: [octJwk] })
  );
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', kid: 'sym' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime('5m')
    .sign(secret);
  assert.equal(await verify(token), false);
});

// --- ordering: auth runs before method and body handling -------------------

const OVER_LIMIT_BYTES = 4 * 1024 * 1024 + 1024;

// Headers-only request: declares an over-limit Content-Length but never sends a
// body. If the server tried to read/drain the body before answering, it would
// wait forever and this times out; if it does not send Connection: close, the
// socket would not be closed by the server. Deterministic, no large upload.
const HEADERS_ONLY_TIMEOUT_MS = 2000;

function headersOnly(path, method = 'POST') {
  const url = new URL(`${baseUrl}${path}`);
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: true });
    const req = http.request(
      { host: url.hostname, port: url.port, path: url.pathname, method, agent,
        headers: { 'Content-Type': 'application/json', 'Content-Length': OVER_LIMIT_BYTES } },
      (res) => {
        res.resume();
        const { statusCode } = res;
        const connection = res.headers.connection;
        // The server must also actually close the socket, promptly.
        const closeTimer = setTimeout(() => { agent.destroy(); reject(new Error('server did not close the socket')); }, HEADERS_ONLY_TIMEOUT_MS);
        res.socket.once('close', () => { clearTimeout(closeTimer); agent.destroy(); resolve({ status: statusCode, connection, socketClosed: true }); });
      }
    );
    req.setTimeout(HEADERS_ONLY_TIMEOUT_MS, () => { agent.destroy(); req.destroy(new Error('timed out waiting for the server to answer and close')); });
    req.on('error', (err) => { agent.destroy(); reject(err); });
    req.flushHeaders();
  });
}

// For the authenticated 413 the server must read the body to find it is too
// large, so a real over-limit upload is needed. The server closes the socket
// without reading the rest, so the client can see a reset before the response:
// retry a few times; any response that does arrive must be the expected one.
const OVERSIZED_ATTEMPTS = 8;

async function postOversized(token) {
  const url = new URL(`${baseUrl}${MCP_PATH}`);
  const payload = Buffer.alloc(OVER_LIMIT_BYTES, 'x');
  for (let attempt = 0; attempt < OVERSIZED_ATTEMPTS; attempt++) {
    const agent = new http.Agent({ keepAlive: true });
    try {
      const result = await new Promise((resolve) => {
        const req = http.request(
          { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', agent,
            headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...(token ? { [TOKEN_HEADER]: token } : {}) } },
          (res) => {
            res.on('error', () => {});
            res.resume();
            resolve({ status: res.statusCode, connection: res.headers.connection });
          }
        );
        req.on('error', () => resolve(null));
        req.end(payload);
      });
      if (result) return result;
    } finally {
      agent.destroy();
    }
  }
  assert.fail('no response received to an over-limit upload');
}

test('unauthenticated GET is 401, not 405', async () => {
  assert.equal((await fetch(`${baseUrl}${MCP_PATH}`)).status, 401);
});

test('unauthenticated POST with an unparseable body is 401, not 400', async () => {
  assert.equal((await post(MCP_PATH, undefined, { body: '{bad' })).status, 401);
});

test('unauthenticated POST over the body limit is 401, not 413', async () => {
  const res = await headersOnly(MCP_PATH);
  assert.equal(res.status, 401);
});

test('authenticated POST over the body limit is 413 with Connection: close', async () => {
  const res = await postOversized(await sign());
  assert.equal(res.status, 413);
  assert.equal(res.connection, 'close');
});

test('401 responses carry Connection: close', async () => {
  const res = await headersOnly(MCP_PATH);
  assert.equal(res.status, 401);
  assert.equal(res.connection, 'close');
  assert.equal(res.socketClosed, true);
});

test('404 responses carry Connection: close', async () => {
  const res = await headersOnly('/other');
  assert.equal(res.status, 404);
  assert.equal(res.connection, 'close');
  assert.equal(res.socketClosed, true);
});

// --- clock tolerance boundary --------------------------------------------------

test('clock tolerance: expired just outside it is rejected, just inside it is accepted', async () => {
  const now = () => Math.floor(Date.now() / 1000);
  const margin = 10;
  // Absolute ceiling: deriving only from the constant would let a bloated tolerance pass.
  assert.ok(CLOCK_TOLERANCE_SECONDS > 0 && CLOCK_TOLERANCE_SECONDS <= 60);
  const outside = await sign({ exp: now() - CLOCK_TOLERANCE_SECONDS - margin });
  const inside = await sign({ exp: now() - CLOCK_TOLERANCE_SECONDS + margin });
  assert.equal((await post(MCP_PATH, outside)).status, 401);
  assert.equal((await post(MCP_PATH, inside)).status, 200);
});

// --- config: JWKS scheme, transport value, loopback -------------------------------

test('JWKS URL must be https unless the host is loopback', () => {
  const withJwks = (u) => ({ ...validEnv, OF_MCP_AUTH_JWKS_URL: u });
  assert.throws(() => loadHttpConfig(withJwks('http://issuer.example/certs')), HttpConfigError);
  assert.throws(() => loadHttpConfig(withJwks('ftp://issuer.example/certs')), HttpConfigError);
  assert.doesNotThrow(() => loadHttpConfig(withJwks('https://issuer.example/certs')));
  assert.doesNotThrow(() => loadHttpConfig(withJwks('http://127.0.0.1:9000/jwks')));
  assert.doesNotThrow(() => loadHttpConfig(withJwks('http://localhost:9000/jwks')));
  assert.doesNotThrow(() => loadHttpConfig(withJwks('http://[::1]:9000/jwks')));
  // Look-alike hosts must not pass a prefix match.
  assert.throws(() => loadHttpConfig(withJwks('http://127.0.0.1.evil.com/x')), HttpConfigError);
  assert.throws(() => loadHttpConfig(withJwks('http://localhost.evil.com/x')), HttpConfigError);
});

test('unrecognised OF_MCP_TRANSPORT value is an error, not a stdio fallback', () => {
  assert.throws(() => isHttpMode({ OF_MCP_TRANSPORT: 'htpp' }, []), HttpConfigError);
  assert.equal(isHttpMode({ OF_MCP_TRANSPORT: '' }, []), false);
  assert.equal(isHttpMode({ OF_MCP_TRANSPORT: 'HTTP' }, []), true);
});

test('misspelled --http flags are errors, not a stdio fallback', () => {
  for (const arg of ['--HTTP', '--http=true', '--https', '--Http']) {
    assert.throws(() => isHttpMode({}, [arg]), HttpConfigError, arg);
  }
  assert.equal(isHttpMode({}, ['--other']), false);
});

test('server entrypoint exits non-zero on a misspelled --http flag', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_MCP_')));
  const result = spawnSync(process.execPath, ['dist/server-test.mjs', '--http=true'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unrecognised argument/);
});

test('OF_MCP_TRANSPORT=stdio together with --http is a conflict', () => {
  assert.throws(() => isHttpMode({ OF_MCP_TRANSPORT: 'stdio' }, ['--http']), HttpConfigError);
  assert.equal(isHttpMode({ OF_MCP_TRANSPORT: 'http' }, ['--http']), true);
});

test('server entrypoint exits non-zero on an unrecognised OF_MCP_TRANSPORT', () => {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_MCP_'))), OF_MCP_TRANSPORT: 'htpp' };
  const result = spawnSync(process.execPath, ['dist/server-test.mjs'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OF_MCP_TRANSPORT must be/);
});

// --- stderr logging invariants ---------------------------------------------------

async function captureStderr(fn) {
  const original = process.stderr.write;
  let out = '';
  process.stderr.write = (chunk, ...rest) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    const cb = rest.find((r) => typeof r === 'function');
    if (cb) cb();
    return true;
  };
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return out;
}

test('rejection is logged with the failing claim, but never the token or its payload', async () => {
  const token = await sign({ audience: 'someone-else' });
  const log = await captureStderr(() => post(MCP_PATH, token));
  assert.match(log, /Token rejected/);
  assert.match(log, /"claim": "aud"/);
  assert.ok(!log.includes(token), 'token must not be logged');
  assert.ok(!log.includes(token.split('.')[1]), 'token payload must not be logged');
  assert.ok(!log.includes('user@example.com'), 'claims must not be logged');
});

test('early rejections log a reason, never the header value', async () => {
  const missing = await captureStderr(() => post(MCP_PATH, undefined));
  assert.match(missing, /Token rejected/);
  assert.match(missing, /"reason": "missing"/);

  const verify = createTokenVerifier(
    { issuer: ISSUER, audience: AUDIENCE, jwksUrl: validEnv.OF_MCP_AUTH_JWKS_URL, tokenHeader: 'authorization' },
    createLocalJWKSet({ keys: [] })
  );
  const secretValue = 'Basic super-secret-credential';
  const log = await captureStderr(() => verify(secretValue));
  assert.match(log, /"reason": "no-bearer"/);
  assert.ok(!log.includes('super-secret-credential'));
});

test('binding to a non-loopback host logs a warning', async () => {
  const config = loadHttpConfig({ ...validEnv, OF_MCP_HTTP_HOST: '0.0.0.0' });
  let extra;
  const log = await captureStderr(async () => {
    extra = await startHttpServer(config, () => new McpServer({ name: 'x', version: '0' }), async () => false);
  });
  await new Promise((resolve) => extra.close(resolve));
  assert.match(log, /non-loopback/);
});

test('binding to loopback logs no such warning', async () => {
  const config = loadHttpConfig(validEnv);
  let extra;
  const log = await captureStderr(async () => {
    extra = await startHttpServer(config, () => new McpServer({ name: 'x', version: '0' }), async () => false);
  });
  await new Promise((resolve) => extra.close(resolve));
  assert.doesNotMatch(log, /non-loopback/);
});

test('an unreachable JWKS URL logs a safe cause, still without token data', async () => {
  // A just-released loopback port: nothing listens, so fetch fails with ECONNREFUSED.
  // (Not a low port like 1: fetch blocks those as "bad port" before connecting.)
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const verify = createTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUrl: `http://127.0.0.1:${deadPort}/certs`,
    tokenHeader: TOKEN_HEADER,
  });
  const token = await sign();
  const log = await captureStderr(() => verify(token));
  assert.match(log, /key-source-error/);
  assert.match(log, /ECONNREFUSED/);
  assert.ok(!log.includes(token));
  assert.ok(!log.includes(token.split('.')[1]));
  assert.ok(!log.includes('user@example.com'));
});

test('validation failures still log only name/code/claim, with no message or cause', async () => {
  const log = await captureStderr(async () => post(MCP_PATH, await sign({ audience: 'someone-else' })));
  assert.doesNotMatch(log, /key-source-error/);
  assert.doesNotMatch(log, /"message"/);
});

// --- key-source error classification ----------------------------------------------

async function withJwksServer(handler, fn) {
  const jwksServer = http.createServer(handler);
  await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${jwksServer.address().port}/certs`);
  } finally {
    await new Promise((resolve) => { jwksServer.close(resolve); jwksServer.closeAllConnections(); });
  }
}

async function verifyAgainstJwks(jwksUrl) {
  const verify = createTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUrl, tokenHeader: TOKEN_HEADER });
  const token = await sign();
  const log = await captureStderr(() => verify(token));
  assert.ok(!log.includes(token) && !log.includes(token.split('.')[1]) && !log.includes('user@example.com'));
  return log;
}

test('a 500 from the JWKS endpoint logs key-source-error with the message', async () => {
  const log = await withJwksServer((_req, res) => { res.writeHead(500); res.end('boom'); }, verifyAgainstJwks);
  assert.match(log, /key-source-error/);
  assert.match(log, /Expected 200 OK/);
});

test('a malformed JWKS document logs ERR_JWKS_INVALID with the message', async () => {
  const log = await withJwksServer(
    (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"keys":"x"}'); },
    verifyAgainstJwks
  );
  assert.match(log, /ERR_JWKS_INVALID/);
  assert.match(log, /key-source-error/);
  assert.match(log, /malformed/);
});

test('a TypeError raised outside the key source does not get its message logged', async () => {
  // A key source that hands back a key of the wrong type makes jose throw a
  // TypeError from its own verification code, not from the key source.
  const wrongKeyType = async () => new TextEncoder().encode('not-an-rsa-key');
  const verify = createTokenVerifier(
    { issuer: ISSUER, audience: AUDIENCE, jwksUrl: validEnv.OF_MCP_AUTH_JWKS_URL, tokenHeader: TOKEN_HEADER },
    wrongKeyType
  );
  const log = await captureStderr(async () => verify(await sign()));
  assert.match(log, /Token rejected/);
  assert.doesNotMatch(log, /key-source-error/);
  assert.doesNotMatch(log, /"message"/);
});

test('a real JWKS timeout logs ERR_JWKS_TIMEOUT with the cause name', async () => {
  // A JWKS server that accepts the request and never answers; jose gives up after 200 ms.
  const JWKS_TIMEOUT_MS = 200;
  const log = await withJwksServer(
    () => {},
    async (jwksUrl) => {
      const verify = createTokenVerifier(
        { issuer: ISSUER, audience: AUDIENCE, jwksUrl, tokenHeader: TOKEN_HEADER },
        createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: JWKS_TIMEOUT_MS })
      );
      return captureStderr(async () => verify(await sign()));
    }
  );
  assert.match(log, /ERR_JWKS_TIMEOUT/);
  assert.match(log, /key-source-error/);
  assert.match(log, /"causeName": "TimeoutError"/);
});

test('a key source that throws null is a logged rejection, not a crash', async () => {
  const verify = createTokenVerifier(
    { issuer: ISSUER, audience: AUDIENCE, jwksUrl: validEnv.OF_MCP_AUTH_JWKS_URL, tokenHeader: TOKEN_HEADER },
    async () => { throw null; }
  );
  let result;
  const log = await captureStderr(async () => { result = await verify(await sign()); });
  assert.equal(result, false);
  assert.match(log, /Token rejected/);
});

test('the default-started server uses the production request timeouts', () => {
  assert.equal(server.requestTimeout, 30000);
  assert.equal(server.headersTimeout, 10000);
});

test('JWKS URL containing credentials is rejected', () => {
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_AUTH_JWKS_URL: 'https://user:secret@issuer.example/certs' }), HttpConfigError);
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_AUTH_JWKS_URL: 'https://user@issuer.example/certs' }), HttpConfigError);
  assert.throws(() => loadHttpConfig({ ...validEnv, OF_MCP_AUTH_JWKS_URL: 'https://:secret@issuer.example/certs' }), HttpConfigError);
});

// --- request timeouts --------------------------------------------------------------

test('an authenticated client that declares a body but sends none is cut off by the request timeout', async () => {
  const config = loadHttpConfig(validEnv);
  const short = { requestMs: 300, headersMs: 200, checkIntervalMs: 50 };
  const slowServer = await startHttpServer(
    config, () => new McpServer({ name: 'x', version: '0' }), async () => true, short);
  try {
    const closedAfterMs = await new Promise((resolve, reject) => {
      const started = Date.now();
      const socket = net.connect(slowServer.address().port, '127.0.0.1', () => {
        socket.write(`POST ${MCP_PATH} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n${TOKEN_HEADER}: t\r\n\r\n`);
      });
      socket.resume();
      socket.on('close', () => resolve(Date.now() - started));
      socket.on('error', () => {});
      setTimeout(() => { socket.destroy(); reject(new Error('server held the socket open')); }, HEADERS_ONLY_TIMEOUT_MS);
    });
    assert.ok(closedAfterMs < HEADERS_ONLY_TIMEOUT_MS);
  } finally {
    slowServer.closeAllConnections();
    await new Promise((resolve) => slowServer.close(resolve));
  }
});
