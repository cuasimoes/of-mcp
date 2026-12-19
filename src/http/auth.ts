/**
 * Generic JWT validation for the HTTP transport.
 *
 * Nothing here is issuer-specific: issuer, audience, JWKS URL and the header
 * to read all come from config, so Cloudflare Access (Cf-Access-Jwt-Assertion)
 * or any other OAuth issuer can sit in front.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { HttpConfig } from './config.js';
import { logger } from '../utils/logger.js';

// Asymmetric algorithms only. Excluding "none" and HS* is what stops an
// attacker forging a token by signing with the public key as an HMAC secret.
export const ALLOWED_ALGORITHMS = [
  'RS256', 'RS384', 'RS512',
  'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512',
  'EdDSA',
];

// Tolerate small clock drift between the issuer and this host.
export const CLOCK_TOLERANCE_SECONDS = 30;

const AUTHORIZATION_HEADER = 'authorization';
const BEARER_PREFIX = /^Bearer\s+/i;

/** Resolves to true only for a token that fully verifies. Never throws. */
export type TokenVerifier = (headerValue: string | undefined) => Promise<boolean>;

/**
 * @param keySource Override for key lookup (tests pass a local JWKS); defaults
 *   to fetching the configured JWKS URL, which jose caches and rotates.
 */
export function createTokenVerifier(
  config: Pick<HttpConfig, 'issuer' | 'audience' | 'jwksUrl' | 'tokenHeader'>,
  keySource: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.jwksUrl))
): TokenVerifier {
  return async (headerValue) => {
    // Early rejections log a reason only, never the header value.
    if (!headerValue) {
      logger.warn('Token rejected', { reason: 'missing' });
      return false;
    }

    let token = headerValue.trim();
    if (config.tokenHeader === AUTHORIZATION_HEADER) {
      if (!BEARER_PREFIX.test(token)) {
        logger.warn('Token rejected', { reason: 'no-bearer' });
        return false;
      }
      token = token.replace(BEARER_PREFIX, '');
    }
    if (!token) {
      logger.warn('Token rejected', { reason: 'missing' });
      return false;
    }

    try {
      await jwtVerify(token, keySource, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ALLOWED_ALGORITHMS,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        // A token that never expires is not acceptable here.
        requiredClaims: ['exp'],
      });
      return true;
    } catch (err) {
      // The client only ever sees a bare 401, but operators need the reason.
      // Log the error class/code and failing claim only; never the token.
      const e = err as { name?: string; code?: string; claim?: string; message?: string; cause?: { code?: string } };
      // Key-retrieval failures (network, timeout, bad JWKS response) carry no
      // token data, and are what an operator needs to debug a misconfigured
      // JWKS URL, so these alone log the message and underlying cause.
      const retrieval =
        e.name === 'TypeError' || e.code === 'ERR_JWKS_TIMEOUT' || e.code === 'ERR_JOSE_GENERIC' || e.code === 'ERR_JWKS_INVALID';
      logger.warn(
        'Token rejected',
        retrieval
          ? { name: e.name, code: e.code, reason: 'jwks-unavailable', message: e.message, cause: e.cause?.code }
          : { name: e.name, code: e.code, claim: e.claim }
      );
      return false;
    }
  };
}
