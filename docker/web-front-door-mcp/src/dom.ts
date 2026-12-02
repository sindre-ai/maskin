import type { parseHTML } from 'linkedom'

/** The document type linkedom gives back, so the code does not need the browser type library. */
export type Doc = ReturnType<typeof parseHTML>['document']
