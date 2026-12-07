import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { checkAgentModelForWorkspace } from './agent-model-check'

/** Thrown when a session is started with a model this workspace cannot run. Nothing starts. */
export class ModelRefusedError extends HTTPException {
	constructor(message: string) {
		super(400, { message })
		this.name = 'ModelRefusedError'
	}
}

/**
 * Refuses, in plain words, a model the workspace cannot run for the agent that would run it. The
 * same check an agent's own model setting gets. Does nothing when no model was named.
 */
export async function assertSessionModelAllowed(
	db: Database,
	params: { workspaceId: string; agentId: string; model: unknown },
): Promise<void> {
	const model = typeof params.model === 'string' ? params.model.trim() : ''
	if (!model) return
	const [agent] = await db
		.select({ llmConfig: actors.llmConfig })
		.from(actors)
		.where(eq(actors.id, params.agentId))
		.limit(1)
	const apiKey = (agent?.llmConfig as { api_key?: unknown } | null)?.api_key
	const refusal = await checkAgentModelForWorkspace(db, {
		workspaceId: params.workspaceId,
		model,
		storedModel: null,
		hasAgentKey: typeof apiKey === 'string' && apiKey.length > 0,
	})
	if (refusal) throw new ModelRefusedError(refusal)
}
