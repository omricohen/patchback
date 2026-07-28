/**
 * Re-export shim. The issue-marker implementation moved to
 * `@patchback/ingest` — the marker is the ingest side of Action mode, and an
 * app with its own feedback UI and database must be able to sign one from its
 * own backend without deploying (or depending on) the Patchback API.
 *
 * `@patchback/api` re-exports the exact same symbols so the routes, the
 * `patchback ci` command, and the existing test battery bind to ONE
 * implementation. Do not reimplement any of this here.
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
} from '@patchback/ingest';
