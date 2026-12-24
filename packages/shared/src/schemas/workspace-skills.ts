import { z } from 'zod'
import { skillNameSchema } from './skills'

export const workspaceSkillSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	name: skillNameSchema,
	description: z.string().nullable(),
	content: z.string(),
	storageKey: z.string(),
	sizeBytes: z.number().int().nonnegative(),
	isValid: z.boolean(),
	createdBy: z.string().uuid().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
})

export type WorkspaceSkill = z.infer<typeof workspaceSkillSchema>

export const MAX_WORKSPACE_SKILL_CONTENT_BYTES = 256_000

export const createWorkspaceSkillSchema = z.object({
	name: skillNameSchema,
	content: z.string().min(1).max(MAX_WORKSPACE_SKILL_CONTENT_BYTES),
})

export type CreateWorkspaceSkillInput = z.infer<typeof createWorkspaceSkillSchema>

export const updateWorkspaceSkillSchema = z
	.object({
		name: skillNameSchema.optional(),
		// Optional only so the Lock switch can be sent alone; a change to the text still needs it.
		content: z.string().min(1).max(MAX_WORKSPACE_SKILL_CONTENT_BYTES).optional(),
		// The Lock switch (stored at metadata.edit_locked). While on, an agent cannot change the
		// skill. Only a person can turn it on or off.
		edit_locked: z.boolean().optional(),
	})
	.refine((b) => b.content !== undefined || b.edit_locked !== undefined, {
		message: 'Send content or edit_locked',
		path: ['content'],
	})

export type UpdateWorkspaceSkillInput = z.infer<typeof updateWorkspaceSkillSchema>

export const attachSkillSchema = z.object({
	workspaceSkillId: z.string().uuid(),
})

export type AttachSkillInput = z.infer<typeof attachSkillSchema>

export const attachSkillsBatchSchema = z.object({
	workspaceSkillIds: z
		.array(z.string().uuid())
		.min(1)
		.max(50)
		.refine((ids) => new Set(ids).size === ids.length, {
			message: 'workspaceSkillIds must not contain duplicates',
		}),
})

export type AttachSkillsBatchInput = z.infer<typeof attachSkillsBatchSchema>
