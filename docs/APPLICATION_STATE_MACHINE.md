# Application State Machine (Phase 6)

Implemented in `lib/application-state.mjs`.

---

## States (13)

```mermaid
stateDiagram-v2
  [*] --> discovered
  discovered --> preflight_complete
  discovered --> preparation_in_progress
  preflight_complete --> preparation_in_progress
  preflight_complete --> ready_for_review
  preparation_in_progress --> ready_for_review
  ready_for_review --> approved_for_prefill: userApprovedPrefill = true
  approved_for_prefill --> prefilled
  prefilled --> awaiting_user_submission
  awaiting_user_submission --> submitted_user_confirmed: userConfirmed = true OR evidenceRef
  awaiting_user_submission --> submission_failed
  approved_for_prefill --> submission_failed
  prefilled --> submission_failed
  submission_failed --> ready_for_review: userVerifiedNotSubmitted if potentially_submitted
  submission_failed --> approved_for_prefill: userVerifiedNotSubmitted if potentially_submitted
  submitted_user_confirmed --> interview
  submitted_user_confirmed --> rejected
  submitted_user_confirmed --> offer
  interview --> rejected
  interview --> offer
  offer --> withdrawn
  discovered --> withdrawn
  ready_for_review --> withdrawn
  approved_for_prefill --> withdrawn
  prefilled --> withdrawn
  awaiting_user_submission --> withdrawn
  submitted_user_confirmed --> withdrawn
  interview --> withdrawn
  submission_failed --> withdrawn
```

Terminal states: `rejected`, `withdrawn`.

---

## Hard Transition Guards

1. **`PREFILL_APPROVAL_REQUIRED`:** Entering `approved_for_prefill` requires `userApprovedPrefill: true`.
2. **`USER_CONFIRMATION_REQUIRED`:** Entering `submitted_user_confirmed` requires `userConfirmed: true` or a non-empty `confirmationEvidenceRef`.
3. **No skip from `prefilled` to `submitted_user_confirmed`:** Must pass through `awaiting_user_submission`.
4. **`POTENTIALLY_SUBMITTED_BLOCK`:** Leaving `submission_failed` to retry requires `userVerifiedNotSubmitted: true` whenever `potentially_submitted` is `true` so crash recovery never double-submits.
5. **`DUPLICATE_APPLICATION`:** `createOrUpdateApplication()` blocks creating a second application for a `job_id` that already reached `submitted_user_confirmed`, `interview`, or `offer`.
