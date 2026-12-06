/**
 * What a handler returns to whatever runs it. Handlers are plain server code a trigger can run
 * instead of, or before, a model session. A handler that finds work for a model to judge returns
 * `session` with the short list in the prompt; one that finds nothing returns none, so no session
 * starts.
 *
 * Kept deliberately small: the runner task owns the registry and the run record, and these two
 * handlers only need to say what they did and whether a model should be woken.
 */
export interface HandlerResult {
	/** done: ran and looked at everything. skipped: could not run (for example no key); nothing was changed. */
	status: 'done' | 'skipped'
	/** One line a person can read in the run record. */
	summary: string
	/** Plain counters for the run record. */
	counts: Record<string, number>
	/** Set only when a model has something to judge or write. Null starts no session. */
	session: { prompt: string } | null
}
