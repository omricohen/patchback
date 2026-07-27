/**
 * Re-export shim. The signed-stateless HMAC primitives moved to
 * `@patchback/ingest` so an app that files its own issues can install them
 * without pulling in Fastify. There is exactly ONE implementation; this module
 * exists only so in-package importers (`browser-token.ts`, tests) are unchanged.
 */
export {
  canonicalJson,
  constantTimeHexEqual,
  hmacHex,
} from '@patchback/ingest';
