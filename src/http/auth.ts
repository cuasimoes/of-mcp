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

// Marks errors that came out of the key source (JWKS fetch/parse/selection), as
// opposed to errors raised elsewhere during verification. Only tagged errors are
// trusted to have a message free of token data. Module-private on purpose.
const FROM_KEY_SOURCE = Symbol('fromKeySource');

// Error codes/names that, when tagged, indicate a key-retrieval problem.
const RETRIEVAL_CODES = ['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC', 'ERR_JWKS_INVALID'];
const RETRIEVAL_NAMES = ['TypeError'];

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
  const taggedKeySource: JWTVerifyGetKey = async (header, input) => {
    try {
      return await keySource(header, input);
    } catch (err) {
      // Frozen/sealed errors can't be tagged; they simply won't be trusted.
      if (typeof err === 'object' && err !== null && Object.isExtensible(err)) {
        (err as Record<symbol, unknown>)[FROM_KEY_SOURCE] = true;
      }
      throw err;
    }
  };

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
      await jwtVerify(token, taggedKeySource, {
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
      // A key source may throw anything, including null/undefined; treat
      // non-objects as an unknown error rather than throwing out of the verifier.
      const e = (typeof err === 'object' && err !== null ? err : {}) as {
        name?: string; code?: string; claim?: string; message?: string;
        cause?: { code?: string | number; name?: string };
        [FROM_KEY_SOURCE]?: boolean;
      };
      // Key-source failures (network, timeout, bad or rejected key set) are what
      // an operator needs to debug a misconfigured JWKS URL, so these alone log
      // message and cause. Requiring BOTH the tag and a known code keeps a future
      // jose error from elsewhere in verification (which might embed header or
      // claim data in its message) out of the log.
      const keySourceError =
        e[FROM_KEY_SOURCE] === true &&
        ((e.name !== undefined && RETRIEVAL_NAMES.includes(e.name)) ||
          (e.code !== undefined && RETRIEVAL_CODES.includes(e.code)));
      logger.warn(
        'Token rejected',
        keySourceError
          ? {
              name: e.name, code: e.code, reason: 'key-source-error', message: e.message,
              cause: e.cause?.code, causeName: e.cause?.name,
            }
          : { name: e.name, code: e.code, claim: e.claim }
      );
      return false;
    }
  };
}
