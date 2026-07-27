/**
 * @patchback/ingest — the ingest side of Patchback's Action mode, packaged.
 *
 * This package is the single source of truth for the signed issue-marker wire
 * format and the shared HMAC primitives. `@patchback/api` re-exports them, so
 * the API routes and `patchback ci` bind to ONE implementation.
 */
export {
  buildSignedIssueBody,
  canonicalJson,
  DEFAULT_MARKER_FRESHNESS_MS,
  hashFeedbackContent,
  ISSUE_MARKER_VERSION,
  signIssueMarker,
  verifyIssueMarker,
  type BuildSignedIssueInput,
  type IssueMarkerPayload,
  type MarkerRejectReason,
  type VerifyMarkerOptions,
  type VerifyMarkerResult,
} from './issue-marker.js';
export { constantTimeHexEqual, hmacHex } from './hmac.js';
