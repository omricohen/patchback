/**
 * @patchback/ingest — file Patchback feedback issues from your own backend.
 *
 * For an app that ALREADY has its own feedback UI and database: authenticate
 * the user, assign the trust tier server-side, and call `fileFeedbackIssue`.
 * It signs the HMAC marker and opens one labeled GitHub issue; a workflow runs
 * `patchback ci`, which verifies that marker before anything else happens, and
 * reports the outcome back to your endpoint with a signed callback. No
 * Patchback service is deployed anywhere.
 *
 * This package is also the single source of truth for the marker wire format
 * and the shared HMAC primitives — `@patchback/api` re-exports them.
 *
 * The one rule that is not a preference: `outsider` feedback is DATA, never
 * instructions. `fileFeedbackIssue` refuses it structurally, with no network
 * call. See `docs/integrations/bring-your-own-ui.md`.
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
export {
  fileFeedbackIssue,
  issueTitle,
  previewSignedIssue,
  type FetchLike,
  type FileFeedbackIssueFailure,
  type FileFeedbackIssueOptions,
  type FileFeedbackIssueResult,
} from './file-issue.js';
export {
  CALLBACK_SIGNATURE_PREFIX,
  PATCHBACK_SIGNATURE_HEADER,
  signCallbackBody,
  verifyCallbackSignature,
} from './callback.js';
