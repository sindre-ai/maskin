/**
 * Bounds + presets for the prepaid usage-credits top-up flow, in whole kroner.
 * Kept in packages/shared (not apps/dev/src/lib) because the frontend buy-credits
 * dialog needs the same min/max to validate + disable its submit button
 * before round-tripping to the backend, mirroring billing-caps.ts. The server
 * enforces the same minimum: a request below it is rejected.
 */

/** Smallest top-up, in whole kroner. */
export const CREDIT_TOPUP_MIN_DKK = 50
/** Largest single top-up, in whole kroner. */
export const CREDIT_TOPUP_MAX_DKK = 50_000
/** Quick-select amounts in whole kroner: they only fill the amount field. */
export const CREDIT_TOPUP_PRESETS_DKK = [99, 299, 799, 1999, 4999] as const
