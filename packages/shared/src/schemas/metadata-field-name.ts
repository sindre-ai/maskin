/**
 * Field names safe to inline via `sql.raw` in `metadata->>'field'` expressions
 * (sort, groupBy, and `metadata.<field>` equality filters) — must start with a
 * letter and contain only letters, numbers, and underscores. Shared by the
 * backend query builder (`apps/dev/src/routes/objects.ts`) and the frontend
 * route (`objects/index.tsx` search validation, `display-panel.tsx` filter
 * rows) so both sides agree on exactly the same set of filterable field names
 * — a field name accepted by one side and rejected by the other is how a
 * filter can silently vanish instead of erroring.
 */
export const SAFE_METADATA_FIELD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/
