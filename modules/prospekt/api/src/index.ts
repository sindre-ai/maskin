// Prospekt API: firm lookups, lookup billing and the outsider sign-in. Not open source, see
// ../../LICENSE. The host app calls configureProspekt() once and then mounts what it needs.
export { configureProspekt, getProspektHost } from './host'
export type { ProspektHost, Tx, WindowLimiterLike } from './host'
export { createFirmLookupRoutes, FIRM_LOOKUPS_PER_MINUTE } from './firm-lookups-routes'
export { mountOutsiderSignin } from './outsider-routes'
export type { OutsiderSigninDeps } from './outsider-routes'
export { outsiderSigninAvailable } from './outsider-signin'
export { readProspectingUsage } from './prospecting-usage'
