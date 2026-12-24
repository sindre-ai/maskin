import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Database } from '@maskin/db'
import { agentFiles, agentSkills, workspaceSkills } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray } from 'drizzle-orm'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { trackWorkspaceSkillLoaded } from '../lib/analytics/workspace-skill-events'
import { logger } from '../lib/logger'

export const AGENT_STORAGE_PREFIX = 'agents'
export const WORKSPACE_SKILLS_PREFIX = 'workspaces'

// Keyed on the skill's UUID so concurrent writers with the same `name` can
// never collide on the same S3 object — a stale rollback from a losing writer
// cannot then delete the winner's object.
export function workspaceSkillKey(workspaceId: string, skillId: string): string {
	return `${WORKSPACE_SKILLS_PREFIX}/${workspaceId}/skills/${skillId}/SKILL.md`
}

// All folder-skill entries (SKILL.md + bundled files) live under this prefix.
// `workspaceSkillKey` is the SKILL.md sub-path of this prefix — a folder skill
// reuses the same SKILL.md key so single-file readers stay valid.
export function workspaceSkillPrefix(workspaceId: string, skillId: string): string {
	return `${WORKSPACE_SKILLS_PREFIX}/${workspaceId}/skills/${skillId}/`
}

export function workspaceSkillFileKey(
	workspaceId: string,
	skillId: string,
	relativePath: string,
): string {
	return `${workspaceSkillPrefix(workspaceId, skillId)}${relativePath}`
}

export type PullWorkspaceSkillsResult = {
	pulled: number
	skipped: number
	failures: { name: string; storageKey: string; error: string }[]
}

/**
 * One entry of the dispatch-payload skill manifest — everything the agent-
 * server host-side stager needs to reconstruct `<sessionDir>/skills/<name>/`
 * without a DB. Bytes are NOT included; agent-server fetches each `storageKey`
 * from S3 directly (`session-workspace.stageSessionSkills`).
 *
 * Folder skills expand into multiple `files` entries; single-file skills
 * carry exactly one entry with `relativePath: 'SKILL.md'`. The manifest
 * shape lets agent-server treat the two cases uniformly — no listing,
 * no prefix-derivation, no per-provider quirks.
 */
export type WorkspaceSkillManifestEntry = {
	name: string
	files: { relativePath: string; storageKey: string }[]
}

export class AgentStorageManager {
	constructor(
		private storage: StorageProvider,
		private db: Database,
	) {}

	/**
	 * Pull all agent files from S3 into a local directory.
	 * Creates the directory structure: /agent/{skills,learnings,memory}
	 */
	async pullAgentFiles(actorId: string, workspaceId: string, localDir: string): Promise<void> {
		const prefix = `agents/${workspaceId}/${actorId}/`
		const keys = await this.storage.list(prefix)

		// Per-key try/catch so one bad object doesn't abort the whole pull with an
		// opaque first-error message. We collect every failure and throw an
		// aggregate at the end so the caller (session-manager.start) sees every
		// missing/unreadable file instead of just the first.
		const failures: { key: string; error: string }[] = []
		for (const key of keys) {
			const relativePath = key.slice(prefix.length)
			const localPath = join(localDir, relativePath)
			try {
				const parentDir = join(localPath, '..')
				await mkdir(parentDir, { recursive: true })
				const data = await this.storage.get(key)
				await writeFile(localPath, data)
			} catch (err) {
				logger.error('Failed to pull agent file', {
					actorId,
					workspaceId,
					key,
					error: String(err),
				})
				failures.push({ key, error: String(err) })
			}
		}

		// Ensure directory structure exists even if empty
		await mkdir(join(localDir, 'skills'), { recursive: true })
		await mkdir(join(localDir, 'learnings'), { recursive: true })
		await mkdir(join(localDir, 'memory'), { recursive: true })
		await mkdir(join(localDir, 'workspace'), { recursive: true })

		logger.info(`Pulled ${keys.length - failures.length}/${keys.length} agent files`, {
			actorId,
			workspaceId,
			failed: failures.length,
		})

		if (failures.length > 0) {
			const summary = failures.map((f) => `${f.key}: ${f.error}`).join('; ')
			throw new Error(
				`Failed to pull ${failures.length}/${keys.length} agent files for ${actorId}: ${summary}`,
			)
		}
	}

	/**
	 * Push new/changed files back to S3 after a session completes.
	 * Pushes the per-session learning file and any memory updates.
	 */
	async pushAgentFiles(
		actorId: string,
		workspaceId: string,
		sessionId: string,
		localDir: string,
	): Promise<void> {
		let pushed = 0

		// Push per-session learning file if it exists
		const learningsDir = join(localDir, 'learnings')
		const learningFile = `session-${sessionId}.md`
		const learningPath = join(learningsDir, learningFile)

		try {
			const data = await readFile(learningPath)
			const relativePath = `learnings/${learningFile}`
			const key = `agents/${workspaceId}/${actorId}/${relativePath}`
			await this.storage.put(key, data)
			await this.upsertFileRecord(
				actorId,
				workspaceId,
				'learning',
				relativePath,
				key,
				data.length,
				sessionId,
			)
			pushed++
		} catch (err) {
			// ENOENT just means the session didn't produce a learning file — fine.
			// Anything else (S3 5xx, auth expiry, DB failure in upsertFileRecord)
			// is a real error we must not swallow silently.
			if (!isFileNotFound(err)) {
				logger.error('Failed to push session learning file', {
					actorId,
					workspaceId,
					sessionId,
					error: String(err),
				})
			}
		}

		// Push memory files (CLAUDE.md, consolidated-learnings.md, etc.).
		// Missing directory is fine (agent may never have written memory); a
		// mid-loop upload failure for any specific file is a real error and is
		// logged per-file so partial uploads don't silently desync.
		const memoryDir = join(localDir, 'memory')
		let memoryFiles: string[] = []
		try {
			memoryFiles = await readdir(memoryDir)
		} catch (err) {
			if (!isFileNotFound(err)) {
				logger.error('Failed to read memory directory', {
					actorId,
					workspaceId,
					sessionId,
					error: String(err),
				})
			}
		}

		for (const file of memoryFiles) {
			const filePath = join(memoryDir, file)
			try {
				const data = await readFile(filePath)
				const relativePath = `memory/${file}`
				const key = `agents/${workspaceId}/${actorId}/${relativePath}`
				await this.storage.put(key, data)
				await this.upsertFileRecord(
					actorId,
					workspaceId,
					'memory',
					relativePath,
					key,
					data.length,
					sessionId,
				)
				pushed++
			} catch (err) {
				logger.error('Failed to push memory file', {
					actorId,
					workspaceId,
					sessionId,
					file,
					error: String(err),
				})
			}
		}

		logger.info(`Pushed ${pushed} files to storage`, { actorId, workspaceId, sessionId })
	}

	/**
	 * Get a single file's content from S3.
	 */
	async getFile(
		actorId: string,
		workspaceId: string,
		fileType: string,
		path: string,
	): Promise<Buffer> {
		const relativePath = `${fileType}/${path}`
		const key = `agents/${workspaceId}/${actorId}/${relativePath}`
		return this.storage.get(key)
	}

	/**
	 * List file records from DB (metadata: id, path, sizeBytes, updatedAt).
	 */
	async listFileRecords(actorId: string, workspaceId: string, fileType?: string) {
		const conditions = [eq(agentFiles.actorId, actorId), eq(agentFiles.workspaceId, workspaceId)]
		if (fileType) conditions.push(eq(agentFiles.fileType, fileType))
		return this.db
			.select()
			.from(agentFiles)
			.where(and(...conditions))
	}

	/**
	 * Upload a single file (skill, config, etc.) to agent storage.
	 */
	async uploadFile(
		actorId: string,
		workspaceId: string,
		fileType: string,
		path: string,
		content: Buffer,
	): Promise<string> {
		const relativePath = `${fileType}/${path}`
		const key = `agents/${workspaceId}/${actorId}/${relativePath}`
		await this.storage.put(key, content)
		await this.upsertFileRecord(actorId, workspaceId, fileType, relativePath, key, content.length)
		return key
	}

	/**
	 * List files for an agent, optionally filtered by type.
	 */
	async listFiles(actorId: string, workspaceId: string, fileType?: string): Promise<string[]> {
		const prefix = fileType
			? `agents/${workspaceId}/${actorId}/${fileType}/`
			: `agents/${workspaceId}/${actorId}/`
		return this.storage.list(prefix)
	}

	/**
	 * Delete a file from agent storage.
	 */
	async deleteFile(
		actorId: string,
		workspaceId: string,
		fileType: string,
		path: string,
	): Promise<void> {
		const relativePath = `${fileType}/${path}`
		const key = `agents/${workspaceId}/${actorId}/${relativePath}`
		await this.storage.delete(key)

		await this.db
			.delete(agentFiles)
			.where(
				and(
					eq(agentFiles.actorId, actorId),
					eq(agentFiles.workspaceId, workspaceId),
					eq(agentFiles.path, relativePath),
				),
			)
	}

	/**
	 * Remove every S3 object stored for one agent (skills, learnings, memory).
	 * The prefix ends in a slash so it can only match this workspace and this
	 * actor id, never another actor whose id merely starts the same way.
	 * Throws if the listing or any single delete fails, after trying every key,
	 * so the caller never reports a delete as complete when objects remain.
	 */
	async deleteAllAgentFiles(actorId: string, workspaceId: string): Promise<void> {
		const prefix = `agents/${workspaceId}/${actorId}/`
		const keys = await this.storage.list(prefix)

		const failures: { key: string; error: string }[] = []
		for (const key of keys) {
			try {
				await this.storage.delete(key)
			} catch (err) {
				logger.error('Failed to delete agent file from storage', {
					actorId,
					workspaceId,
					key,
					error: String(err),
				})
				failures.push({ key, error: String(err) })
			}
		}

		if (failures.length > 0) {
			throw new Error(
				`Failed to delete ${failures.length}/${keys.length} agent files for ${actorId}: ${failures
					.map((f) => `${f.key}: ${f.error}`)
					.join('; ')}`,
			)
		}
	}

	async putWorkspaceSkill(
		workspaceId: string,
		skillId: string,
		content: string,
	): Promise<{ storageKey: string; sizeBytes: number }> {
		const storageKey = workspaceSkillKey(workspaceId, skillId)
		const buffer = Buffer.from(content, 'utf-8')
		await this.storage.put(storageKey, buffer)
		return { storageKey, sizeBytes: buffer.length }
	}

	async getWorkspaceSkill(workspaceId: string, skillId: string): Promise<string> {
		const storageKey = workspaceSkillKey(workspaceId, skillId)
		const buffer = await this.storage.get(storageKey)
		return buffer.toString('utf-8')
	}

	async deleteWorkspaceSkill(workspaceId: string, skillId: string): Promise<void> {
		const storageKey = workspaceSkillKey(workspaceId, skillId)
		await this.storage.delete(storageKey)
	}

	/**
	 * Write a single bundled file under the folder-skill prefix at
	 * `<relativePath>` (e.g. `SKILL.md`, `reference/style.md`). Used by the
	 * folder-upload path to land each entry from the extracted zip.
	 */
	async putWorkspaceSkillFile(
		workspaceId: string,
		skillId: string,
		relativePath: string,
		data: Buffer,
	): Promise<string> {
		const key = workspaceSkillFileKey(workspaceId, skillId, relativePath)
		await this.storage.put(key, data)
		return key
	}

	/**
	 * List every file under a folder skill's prefix as `(relativePath, key)`
	 * pairs. Used by the download endpoint to rebuild the bundle zip from S3.
	 * `relativePath` is the path the upload path would later receive again on
	 * round-trip (i.e. `SKILL.md`, `reference/style.md`).
	 */
	async listWorkspaceSkillFiles(
		workspaceId: string,
		skillId: string,
	): Promise<{ relativePath: string; key: string }[]> {
		const prefix = workspaceSkillPrefix(workspaceId, skillId)
		const keys = await this.storage.list(prefix)
		return keys.map((key) => ({ relativePath: key.slice(prefix.length), key }))
	}

	/**
	 * Same as `listWorkspaceSkillFiles` but carries the object size for each
	 * entry. Used by the settings page's inline file tree, where each row
	 * displays a per-file size next to its relative path.
	 */
	async listWorkspaceSkillFilesWithSize(
		workspaceId: string,
		skillId: string,
	): Promise<{ relativePath: string; sizeBytes: number }[]> {
		const prefix = workspaceSkillPrefix(workspaceId, skillId)
		const entries = await this.storage.listWithMetadata(prefix)
		return entries.map(({ key, size }) => ({
			relativePath: key.slice(prefix.length),
			sizeBytes: size,
		}))
	}

	/**
	 * Fetch a single bundled file by its absolute storage key. Thin pass-through
	 * to the storage provider so route handlers don't have to import the
	 * provider directly.
	 */
	async getWorkspaceSkillFile(key: string): Promise<Buffer> {
		return this.storage.get(key)
	}

	/**
	 * Remove every object under a folder skill's prefix, except the relative
	 * paths in `keepRelativePaths`. Used by the replace flow AFTER the new
	 * bundle is written so the prior bundle's stale files don't survive —
	 * deleting last means a failed replace leaves the old bundle intact.
	 */
	async clearWorkspaceSkillFolder(
		workspaceId: string,
		skillId: string,
		options: { keepRelativePaths?: Set<string> } = {},
	): Promise<void> {
		const prefix = workspaceSkillPrefix(workspaceId, skillId)
		const keys = await this.storage.list(prefix)
		for (const key of keys) {
			if (options.keepRelativePaths?.has(key.slice(prefix.length))) continue
			try {
				await this.storage.delete(key)
			} catch (err) {
				logger.warn('Failed to delete workspace skill file during replace', {
					workspaceId,
					skillId,
					key,
					error: String(err),
				})
			}
		}
	}

	/**
	 * The skills a session stages: the ones attached to the agent, plus the workspace skills named in
	 * `extraSkillNames` (the skills of the integrations the agent may use). Nothing is written to the
	 * agent. A skill that is both attached and named is staged once.
	 */
	private async selectSessionSkills(
		actorId: string,
		workspaceId: string,
		extraSkillNames: string[],
		keepAttached: ((skillName: string) => boolean) | null = null,
	): Promise<{ id: string; name: string; storageKey: string; isFolder: boolean }[]> {
		const columns = {
			id: workspaceSkills.id,
			name: workspaceSkills.name,
			storageKey: workspaceSkills.storageKey,
			isFolder: workspaceSkills.isFolder,
		}
		const allAttached = await this.db
			.select(columns)
			.from(agentSkills)
			.innerJoin(workspaceSkills, eq(workspaceSkills.id, agentSkills.workspaceSkillId))
			.where(
				and(
					eq(agentSkills.actorId, actorId),
					eq(workspaceSkills.workspaceId, workspaceId),
					eq(workspaceSkills.isValid, true),
				),
			)
		// `keepAttached` narrows the agent's own skills only; the integration skills in
		// `extraSkillNames` are added below either way.
		const attached = keepAttached ? allAttached.filter((r) => keepAttached(r.name)) : allAttached
		if (keepAttached) {
			logger.info('Staging fewer attached skills for a wake session', {
				actorId,
				workspaceId,
				attached: allAttached.length,
				staged: attached.length,
			})
		}
		if (extraSkillNames.length === 0) return attached
		const named = await this.db
			.select(columns)
			.from(workspaceSkills)
			.where(
				and(
					eq(workspaceSkills.workspaceId, workspaceId),
					eq(workspaceSkills.isValid, true),
					inArray(workspaceSkills.name, extraSkillNames),
				),
			)
		const seen = new Set(attached.map((r) => r.id))
		return [...attached, ...named.filter((r) => !seen.has(r.id))]
	}

	/** Which of these skill names exist as valid skills in the workspace. */
	async existingSkillNames(workspaceId: string, names: string[]): Promise<Set<string>> {
		if (names.length === 0) return new Set()
		const rows = await this.db
			.select({ name: workspaceSkills.name })
			.from(workspaceSkills)
			.where(
				and(
					eq(workspaceSkills.workspaceId, workspaceId),
					eq(workspaceSkills.isValid, true),
					inArray(workspaceSkills.name, names),
				),
			)
		return new Set(rows.map((r) => r.name))
	}

	/**
	 * Collision rule — agent-local wins unless `overwrite: true`. If a
	 * `skills/<name>/` folder already exists on disk, the workspace skill for
	 * that name is skipped so per-agent tweaks survive. On resume we pass
	 * `overwrite: true` so updated workspace-skill content is re-pulled over
	 * stale snapshot contents.
	 */
	async pullWorkspaceSkillsForAgent(
		actorId: string,
		workspaceId: string,
		localDir: string,
		options: {
			overwrite?: boolean
			sessionId?: string
			extraSkillNames?: string[]
			/** Stage only the attached skills that pass this test (a wake session). Absent: all. */
			keepAttached?: ((skillName: string) => boolean) | null
		} = {},
	): Promise<PullWorkspaceSkillsResult> {
		const extraSkillNames = options.extraSkillNames ?? []
		const rows = await this.selectSessionSkills(
			actorId,
			workspaceId,
			extraSkillNames,
			options.keepAttached,
		)

		if (rows.length === 0) {
			logger.info('No workspace skills attached to agent', { actorId, workspaceId })
			return { pulled: 0, skipped: 0, failures: [] }
		}

		const skillsDir = join(localDir, 'skills')
		await mkdir(skillsDir, { recursive: true })

		let pulled = 0
		let skipped = 0
		const failures: { name: string; storageKey: string; error: string }[] = []

		for (const { id: skillId, name, storageKey, isFolder } of rows) {
			const skillFolder = join(skillsDir, name)
			if (!options.overwrite && (await folderExists(skillFolder))) {
				skipped++
				logger.info('Skipping workspace skill — agent-local folder already exists', {
					actorId,
					workspaceId,
					name,
				})
				continue
			}

			try {
				// Fetch every file BEFORE touching the local folder: a storage
				// failure must not destroy an existing copy (resume passes
				// `overwrite: true` after restoring the snapshot) or leave a
				// partial folder behind.
				const files = isFolder
					? await this.fetchFolderSkillFiles(workspaceId, skillId)
					: [{ relativePath: 'SKILL.md', data: await this.storage.get(storageKey) }]

				if (options.overwrite) {
					await rm(skillFolder, { recursive: true, force: true })
				}
				try {
					for (const { relativePath, data } of files) {
						const destPath = join(skillFolder, relativePath)
						await mkdir(dirname(destPath), { recursive: true })
						await writeFile(destPath, data)
					}
				} catch (err) {
					// A partial folder would satisfy folderExists() and read as a
					// complete agent-local skill on the next pull — remove it.
					await rm(skillFolder, { recursive: true, force: true }).catch(() => {})
					throw err
				}

				// Ship-metric event, one per file, so the dashboard can split
				// single-file vs folder and see which files inside a bundle are
				// actually read by agents (vs. dead weight). Fire-and-forget so an
				// analytics outage cannot fail the pull.
				for (const { relativePath } of files) {
					void capturePosthogEvent('agent_skill_file_read', actorId, {
						workspace_id: workspaceId,
						actor_id: actorId,
						skill_id: skillId,
						is_folder: isFolder,
						file_path: relativePath,
					})
				}
				// Workspace Skills bet ship metric — one event per skill hydrated
				// into the container's /agent/skills/ directory, independent of
				// per-file `agent_skill_file_read` granularity.
				void trackWorkspaceSkillLoaded({
					workspaceId,
					agentActorId: actorId,
					skillName: name,
					sessionId: options.sessionId ?? null,
				})
				if (isFolder) {
					logger.info('Hydrated folder skill onto agent disk', {
						actorId,
						workspaceId,
						skillId,
						name,
						fileCount: files.length,
					})
				}
				pulled++
			} catch (err) {
				logger.error('Failed to pull workspace skill', {
					actorId,
					workspaceId,
					name,
					storageKey,
					error: String(err),
				})
				failures.push({ name, storageKey, error: String(err) })
			}
		}

		logger.info('Pulled workspace skills for agent', {
			actorId,
			workspaceId,
			pulled,
			skipped,
			failed: failures.length,
		})

		return { pulled, skipped, failures }
	}

	/**
	 * Resolve every workspace skill attached to `actorId` in `workspaceId` into
	 * the payload manifest agent-server needs to stage `<sessionDir>/skills/`
	 * host-side. Reads the exact same `agentSkills × workspaceSkills` join
	 * `pullWorkspaceSkillsForAgent` reads — same `isValid=true` filter, same
	 * per-workspace scoping — so a session dispatched to a remote agent-server
	 * receives byte-for-byte the same skill set the dev-fallback path would
	 * have staged locally, without duplicating the join predicate.
	 *
	 * For folder skills, expands to the full per-file listing via `listWorkspaceSkillFiles`.
	 * For single-file skills, emits one `SKILL.md` entry keyed on `workspaceSkillKey`.
	 *
	 * Returns an empty array (never throws) when the agent has no attached skills —
	 * an agent-server that receives an empty manifest simply skips staging.
	 */
	async resolveWorkspaceSkillManifest(
		actorId: string,
		workspaceId: string,
		extraSkillNames: string[] = [],
		keepAttached: ((skillName: string) => boolean) | null = null,
	): Promise<WorkspaceSkillManifestEntry[]> {
		const rows = await this.selectSessionSkills(actorId, workspaceId, extraSkillNames, keepAttached)

		if (rows.length === 0) return []

		const manifest: WorkspaceSkillManifestEntry[] = []
		for (const { id: skillId, name, storageKey, isFolder } of rows) {
			if (isFolder) {
				const entries = await this.listWorkspaceSkillFiles(workspaceId, skillId)
				// A folder skill with zero files is a partial-write artefact — the
				// same case `fetchFolderSkillFiles` treats as a per-skill failure.
				// Skip it here so agent-server doesn't stage an empty `<name>/` dir
				// that would masquerade as a working skill. Log so the operator
				// can still see the anomaly rather than losing it entirely.
				if (entries.length === 0) {
					logger.warn('Folder skill has no files — omitting from dispatch manifest', {
						actorId,
						workspaceId,
						skillId,
						name,
					})
					continue
				}
				manifest.push({
					name,
					files: entries.map(({ relativePath, key }) => ({ relativePath, storageKey: key })),
				})
			} else {
				manifest.push({ name, files: [{ relativePath: 'SKILL.md', storageKey }] })
			}
		}
		return manifest
	}

	// Fetch every entry of a folder skill into memory (bundles are capped at
	// 10MB at upload time, so buffering is fine). Fetching before any disk
	// write keeps hydration all-or-nothing: a failed fetch leaves the agent's
	// existing copy untouched. Throws on an empty prefix — that's a
	// partial-write artefact (e.g. a replace flow that crashed mid-upload) and
	// must surface as a per-skill failure instead of the agent silently
	// booting with an empty skill folder.
	private async fetchFolderSkillFiles(
		workspaceId: string,
		skillId: string,
	): Promise<{ relativePath: string; data: Buffer }[]> {
		const entries = await this.listWorkspaceSkillFiles(workspaceId, skillId)
		if (entries.length === 0) {
			throw new Error(`Folder skill has no files at prefix (skillId=${skillId})`)
		}
		const files: { relativePath: string; data: Buffer }[] = []
		for (const { relativePath, key } of entries) {
			files.push({ relativePath, data: await this.getWorkspaceSkillFile(key) })
		}
		return files
	}

	private async upsertFileRecord(
		actorId: string,
		workspaceId: string,
		fileType: string,
		path: string,
		storageKey: string,
		sizeBytes: number,
		sessionId?: string,
	): Promise<void> {
		// Try update first, insert if not exists
		const updated = await this.db
			.update(agentFiles)
			.set({ storageKey, sizeBytes, sessionId, updatedAt: new Date() })
			.where(
				and(
					eq(agentFiles.actorId, actorId),
					eq(agentFiles.workspaceId, workspaceId),
					eq(agentFiles.path, path),
				),
			)
			.returning()

		if (updated.length === 0) {
			await this.db.insert(agentFiles).values({
				actorId,
				workspaceId,
				fileType,
				path,
				storageKey,
				sizeBytes,
				sessionId,
			})
		}
	}
}

async function folderExists(path: string): Promise<boolean> {
	try {
		const s = await stat(path)
		return s.isDirectory()
	} catch {
		return false
	}
}

function isFileNotFound(err: unknown): boolean {
	return (
		typeof err === 'object' &&
		err !== null &&
		'code' in err &&
		(err as { code?: string }).code === 'ENOENT'
	)
}
