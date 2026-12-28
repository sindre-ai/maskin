import { vi } from 'vitest'

vi.mock('node:fs/promises', () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(Buffer.from('file content')),
	readdir: vi.fn().mockResolvedValue([]),
	rm: vi.fn().mockResolvedValue(undefined),
	stat: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
}))

const { capturePosthogEventMock, trackWorkspaceSkillLoadedMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
	trackWorkspaceSkillLoadedMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))
// Mocked separately from capturePosthogEvent so per-file-read count assertions
// in this file don't have to also account for the per-skill loaded emit.
vi.mock('../../lib/analytics/workspace-skill-events', () => ({
	trackWorkspaceSkillLoaded: trackWorkspaceSkillLoadedMock,
}))

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { StorageProvider } from '@maskin/storage'
import {
	AgentStorageManager,
	workspaceSkillFileKey,
	workspaceSkillKey,
	workspaceSkillPrefix,
} from '../../services/agent-storage'
import { createTestContext } from '../setup'

function createMockStorage() {
	return {
		put: vi.fn().mockResolvedValue(undefined),
		get: vi.fn().mockResolvedValue(Buffer.from('s3 content')),
		list: vi.fn().mockResolvedValue([]),
		listWithMetadata: vi.fn().mockResolvedValue([]),
		delete: vi.fn().mockResolvedValue(undefined),
		exists: vi.fn().mockResolvedValue(false),
		ensureBucket: vi.fn().mockResolvedValue(undefined),
	}
}

describe('AgentStorageManager', () => {
	const actorId = 'actor-123'
	const workspaceId = 'ws-123'
	let storage: ReturnType<typeof createMockStorage>
	let manager: AgentStorageManager
	let mockResults: Record<string, unknown>

	beforeEach(() => {
		vi.clearAllMocks()
		storage = createMockStorage()
		const ctx = createTestContext()
		mockResults = ctx.mockResults
		manager = new AgentStorageManager(storage as StorageProvider, ctx.db)
	})

	describe('pullAgentFiles()', () => {
		it('downloads files from S3 and writes locally', async () => {
			const prefix = `agents/${workspaceId}/${actorId}/`
			storage.list.mockResolvedValue([
				`${prefix}skills/my-skill/SKILL.md`,
				`${prefix}memory/CLAUDE.md`,
			])
			storage.get.mockResolvedValue(Buffer.from('file data'))

			await manager.pullAgentFiles(actorId, workspaceId, '/tmp/agent')

			expect(storage.list).toHaveBeenCalledWith(prefix)
			expect(storage.get).toHaveBeenCalledTimes(2)
			expect(writeFile).toHaveBeenCalledTimes(2)
			// Ensures directory structure created
			expect(mkdir).toHaveBeenCalled()
		})

		it('creates empty directory structure even with no files', async () => {
			storage.list.mockResolvedValue([])

			await manager.pullAgentFiles(actorId, workspaceId, '/tmp/agent')

			// Should create skills, learnings, memory, workspace dirs
			expect(mkdir).toHaveBeenCalledWith(expect.stringContaining('skills'), { recursive: true })
			expect(mkdir).toHaveBeenCalledWith(expect.stringContaining('learnings'), { recursive: true })
			expect(mkdir).toHaveBeenCalledWith(expect.stringContaining('memory'), { recursive: true })
			expect(mkdir).toHaveBeenCalledWith(expect.stringContaining('workspace'), { recursive: true })
		})

		it('continues past per-file failures, then throws an aggregate error naming each failed key', async () => {
			// Without per-key try/catch, the first bad object would abort the whole
			// pull with only its key in the error message. The aggregate error must
			// name every failure so operators can see the full divergence.
			const prefix = `agents/${workspaceId}/${actorId}/`
			storage.list.mockResolvedValue([
				`${prefix}memory/CLAUDE.md`,
				`${prefix}skills/broken/SKILL.md`,
				`${prefix}learnings/session-1.md`,
			])
			storage.get.mockImplementation(async (key: string) => {
				if (key.includes('broken')) throw new Error('NoSuchKey')
				return Buffer.from('ok', 'utf-8')
			})

			await expect(manager.pullAgentFiles(actorId, workspaceId, '/tmp/agent')).rejects.toThrow(
				/skills\/broken\/SKILL\.md/,
			)

			// The two healthy files were still written despite the middle failure.
			expect(writeFile).toHaveBeenCalledWith(
				join('/tmp/agent/memory/CLAUDE.md'),
				expect.any(Buffer),
			)
			expect(writeFile).toHaveBeenCalledWith(
				join('/tmp/agent/learnings/session-1.md'),
				expect.any(Buffer),
			)
		})
	})

	describe('pushAgentFiles()', () => {
		it('pushes learning file to S3', async () => {
			;(readFile as ReturnType<typeof vi.fn>).mockResolvedValue(Buffer.from('learning data'))
			;(readdir as ReturnType<typeof vi.fn>).mockResolvedValue([])
			// Mock the DB upsert (update returns empty → insert)
			mockResults.update = []
			mockResults.insert = []

			await manager.pushAgentFiles(actorId, workspaceId, 'session-1', '/tmp/agent')

			const expectedKey = `agents/${workspaceId}/${actorId}/learnings/session-session-1.md`
			expect(storage.put).toHaveBeenCalledWith(expectedKey, expect.any(Buffer))
		})

		it('pushes memory files to S3', async () => {
			// Learning file doesn't exist
			;(readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
				Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
			)
			// Memory dir has files
			;(readdir as ReturnType<typeof vi.fn>).mockResolvedValue(['CLAUDE.md', 'notes.md'])
			;(readFile as ReturnType<typeof vi.fn>).mockResolvedValue(Buffer.from('memory data'))
			mockResults.update = []
			mockResults.insert = []

			await manager.pushAgentFiles(actorId, workspaceId, 'session-1', '/tmp/agent')

			expect(storage.put).toHaveBeenCalledWith(
				`agents/${workspaceId}/${actorId}/memory/CLAUDE.md`,
				expect.any(Buffer),
			)
		})
	})

	describe('getFile()', () => {
		it('constructs correct S3 key and returns content', async () => {
			const content = Buffer.from('skill content')
			storage.get.mockResolvedValue(content)

			const result = await manager.getFile(actorId, workspaceId, 'skills', 'my-skill/SKILL.md')

			expect(result).toBe(content)
			expect(storage.get).toHaveBeenCalledWith(
				`agents/${workspaceId}/${actorId}/skills/my-skill/SKILL.md`,
			)
		})
	})

	describe('uploadFile()', () => {
		it('uploads to S3 and upserts DB record', async () => {
			const content = Buffer.from('skill data')
			mockResults.update = []
			mockResults.insert = []

			const key = await manager.uploadFile(
				actorId,
				workspaceId,
				'skills',
				'my-skill/SKILL.md',
				content,
			)

			expect(key).toBe(`agents/${workspaceId}/${actorId}/skills/my-skill/SKILL.md`)
			expect(storage.put).toHaveBeenCalledWith(key, content)
		})
	})

	describe('listFileRecords()', () => {
		it('queries DB for file records', async () => {
			const records = [{ path: 'skills/a/SKILL.md', sizeBytes: 100 }]
			mockResults.select = records

			const result = await manager.listFileRecords(actorId, workspaceId, 'skills')

			expect(result).toEqual(records)
		})
	})

	describe('listFiles()', () => {
		it('lists files with type prefix', async () => {
			storage.list.mockResolvedValue(['key1', 'key2'])

			const result = await manager.listFiles(actorId, workspaceId, 'skills')

			expect(storage.list).toHaveBeenCalledWith(`agents/${workspaceId}/${actorId}/skills/`)
			expect(result).toEqual(['key1', 'key2'])
		})

		it('lists all files without type filter', async () => {
			storage.list.mockResolvedValue(['key1'])

			await manager.listFiles(actorId, workspaceId)

			expect(storage.list).toHaveBeenCalledWith(`agents/${workspaceId}/${actorId}/`)
		})
	})

	describe('deleteFile()', () => {
		it('deletes from S3 and DB', async () => {
			await manager.deleteFile(actorId, workspaceId, 'skills', 'my-skill/SKILL.md')

			expect(storage.delete).toHaveBeenCalledWith(
				`agents/${workspaceId}/${actorId}/skills/my-skill/SKILL.md`,
			)
		})
	})

	describe('workspace skills', () => {
		const skillId = '11111111-1111-1111-1111-111111111111'
		const expectedKey = `workspaces/${workspaceId}/skills/${skillId}/SKILL.md`

		describe('putWorkspaceSkill()', () => {
			it('writes SKILL.md to the workspace-scoped S3 prefix', async () => {
				const result = await manager.putWorkspaceSkill(
					workspaceId,
					skillId,
					'---\nname: deploy-check\n---\nHello',
				)

				expect(storage.put).toHaveBeenCalledWith(expectedKey, expect.any(Buffer))
				expect(result.storageKey).toBe(expectedKey)
				expect(result.sizeBytes).toBeGreaterThan(0)
			})

			it('round-trips content with getWorkspaceSkill()', async () => {
				const content = '---\nname: deploy-check\n---\nBody'
				let written: Buffer | null = null
				storage.put.mockImplementation(async (_key, data) => {
					written = data as Buffer
				})
				storage.get.mockImplementation(async (key) => {
					if (key === expectedKey && written) return written
					throw new Error(`unexpected key: ${key}`)
				})

				await manager.putWorkspaceSkill(workspaceId, skillId, content)
				const readBack = await manager.getWorkspaceSkill(workspaceId, skillId)

				expect(readBack).toBe(content)
			})
		})

		describe('getWorkspaceSkill()', () => {
			it('reads and decodes the workspace-scoped S3 key', async () => {
				storage.get.mockResolvedValue(Buffer.from('Some skill body', 'utf-8'))

				const content = await manager.getWorkspaceSkill(workspaceId, skillId)

				expect(storage.get).toHaveBeenCalledWith(expectedKey)
				expect(content).toBe('Some skill body')
			})
		})

		describe('deleteWorkspaceSkill()', () => {
			it('removes the workspace-scoped S3 key', async () => {
				await manager.deleteWorkspaceSkill(workspaceId, skillId)

				expect(storage.delete).toHaveBeenCalledWith(expectedKey)
			})
		})

		describe('pullWorkspaceSkillsForAgent()', () => {
			const deployCheckId = '22222222-2222-2222-2222-222222222222'
			const prReviewId = '33333333-3333-3333-3333-333333333333'
			const docxId = '44444444-4444-4444-4444-444444444444'

			beforeEach(() => {
				// vi.clearAllMocks() clears call history but not implementations,
				// so a per-test stat.mockImplementation() bleeds into later tests.
				// Reset to the default ENOENT before each case so collision-rule
				// tests stay isolated from the "agent-local wins" override below.
				;(stat as ReturnType<typeof vi.fn>).mockRejectedValue(
					Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
				)
			})

			it('downloads each attached skill into skills/<name>/SKILL.md', async () => {
				mockResults.select = [
					{
						id: deployCheckId,
						name: 'deploy-check',
						storageKey: workspaceSkillKey(workspaceId, deployCheckId),
						isFolder: false,
					},
					{
						id: prReviewId,
						name: 'pr-review',
						storageKey: workspaceSkillKey(workspaceId, prReviewId),
						isFolder: false,
					},
				]
				storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

				await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

				expect(storage.get).toHaveBeenCalledTimes(2)
				expect(storage.get).toHaveBeenCalledWith(workspaceSkillKey(workspaceId, deployCheckId))
				expect(storage.get).toHaveBeenCalledWith(workspaceSkillKey(workspaceId, prReviewId))
				expect(writeFile).toHaveBeenCalledWith(
					join('/tmp/agent/skills/deploy-check/SKILL.md'),
					expect.any(Buffer),
				)
				expect(writeFile).toHaveBeenCalledWith(
					join('/tmp/agent/skills/pr-review/SKILL.md'),
					expect.any(Buffer),
				)
			})

			it('stages only the attached skills that pass keepAttached, and still adds the integration skill', async () => {
				const gmailId = '55555555-5555-5555-5555-555555555555'
				mockResults.selectQueue = [
					[
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
						{
							id: prReviewId,
							name: 'pr-review',
							storageKey: workspaceSkillKey(workspaceId, prReviewId),
							isFolder: false,
						},
					],
					[
						{
							id: gmailId,
							name: 'gmail-mail',
							storageKey: workspaceSkillKey(workspaceId, gmailId),
							isFolder: false,
						},
					],
				]
				storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

				const result = await manager.pullWorkspaceSkillsForAgent(
					actorId,
					workspaceId,
					'/tmp/agent',
					{ extraSkillNames: ['gmail-mail'], keepAttached: (name) => name === 'pr-review' },
				)

				expect(result.pulled).toBe(2)
				expect(storage.get).toHaveBeenCalledWith(workspaceSkillKey(workspaceId, prReviewId))
				expect(storage.get).toHaveBeenCalledWith(workspaceSkillKey(workspaceId, gmailId))
				expect(storage.get).not.toHaveBeenCalledWith(workspaceSkillKey(workspaceId, deployCheckId))
			})

			it('also stages the named integration skill, once, and writes nothing to the agent', async () => {
				const gmailId = '55555555-5555-5555-5555-555555555555'
				mockResults.selectQueue = [
					[
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
					],
					[
						{
							id: gmailId,
							name: 'gmail-mail',
							storageKey: workspaceSkillKey(workspaceId, gmailId),
							isFolder: false,
						},
						// Already attached to the agent: must not be staged a second time.
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
					],
				]
				storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

				const result = await manager.pullWorkspaceSkillsForAgent(
					actorId,
					workspaceId,
					'/tmp/agent',
					{ extraSkillNames: ['gmail-mail', 'deploy-check'] },
				)

				expect(result.pulled).toBe(2)
				expect(storage.get).toHaveBeenCalledTimes(2)
				expect(writeFile).toHaveBeenCalledWith(
					join('/tmp/agent/skills/gmail-mail/SKILL.md'),
					expect.any(Buffer),
				)
			})

			it('stages no integration skill when none is named', async () => {
				mockResults.select = []

				await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

				expect(writeFile).not.toHaveBeenCalled()
			})

			it('is a no-op when the agent has no attached skills', async () => {
				mockResults.select = []

				await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

				expect(storage.get).not.toHaveBeenCalled()
				expect(writeFile).not.toHaveBeenCalled()
			})

			it('does not throw when an attached skill cannot be pulled from S3', async () => {
				// A single missing/unreadable skill must NOT block agent startup.
				// The session continues with whatever skills did load; operators see
				// the divergence via the per-skill error log written by the manager.
				mockResults.select = [
					{
						id: deployCheckId,
						name: 'deploy-check',
						storageKey: workspaceSkillKey(workspaceId, deployCheckId),
						isFolder: false,
					},
					{
						id: prReviewId,
						name: 'pr-review',
						storageKey: workspaceSkillKey(workspaceId, prReviewId),
						isFolder: false,
					},
				]
				storage.get.mockRejectedValueOnce(new Error('NoSuchKey'))
				storage.get.mockResolvedValueOnce(Buffer.from('body', 'utf-8'))

				const result = await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')
				expect(result.pulled).toBe(1)
				expect(result.failures).toHaveLength(1)
				expect(result.failures[0]?.name).toBe('deploy-check')

				// pr-review still gets written
				expect(writeFile).toHaveBeenCalledWith(
					join('/tmp/agent/skills/pr-review/SKILL.md'),
					expect.any(Buffer),
				)
				// deploy-check (the failing one) is not written
				expect(writeFile).not.toHaveBeenCalledWith(
					join('/tmp/agent/skills/deploy-check/SKILL.md'),
					expect.any(Buffer),
				)
			})

			it('skips skills whose folder already exists on disk (agent-local wins)', async () => {
				mockResults.select = [
					{
						id: deployCheckId,
						name: 'deploy-check',
						storageKey: workspaceSkillKey(workspaceId, deployCheckId),
						isFolder: false,
					},
					{
						id: prReviewId,
						name: 'pr-review',
						storageKey: workspaceSkillKey(workspaceId, prReviewId),
						isFolder: false,
					},
				]
				// deploy-check exists locally, pr-review does not
				const existingFolder = join('/tmp/agent/skills/deploy-check')
				;(stat as ReturnType<typeof vi.fn>).mockImplementation(async (path: string) => {
					if (path === existingFolder) {
						return { isDirectory: () => true } as { isDirectory: () => boolean }
					}
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
				})
				storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

				await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

				expect(storage.get).toHaveBeenCalledTimes(1)
				expect(storage.get).toHaveBeenCalledWith(workspaceSkillKey(workspaceId, prReviewId))
				expect(writeFile).toHaveBeenCalledWith(
					join('/tmp/agent/skills/pr-review/SKILL.md'),
					expect.any(Buffer),
				)
				expect(writeFile).not.toHaveBeenCalledWith(
					join('/tmp/agent/skills/deploy-check/SKILL.md'),
					expect.any(Buffer),
				)
			})

			it('fires agent_skill_file_read once per single-file skill with is_folder=false', async () => {
				// Single-file path is the bet's second ship-metric branch — the
				// dashboard splits single vs folder by `is_folder`, so this event
				// must fire even when the legacy SKILL.md path is taken.
				mockResults.select = [
					{
						id: deployCheckId,
						name: 'deploy-check',
						storageKey: workspaceSkillKey(workspaceId, deployCheckId),
						isFolder: false,
					},
				]
				storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

				await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

				expect(capturePosthogEventMock).toHaveBeenCalledTimes(1)
				expect(capturePosthogEventMock).toHaveBeenCalledWith(
					'agent_skill_file_read',
					actorId,
					expect.objectContaining({
						workspace_id: workspaceId,
						actor_id: actorId,
						skill_id: deployCheckId,
						is_folder: false,
						file_path: 'SKILL.md',
					}),
				)
			})

			describe('folder skills', () => {
				const prefix = workspaceSkillPrefix(workspaceId, docxId)
				const folderRow = {
					id: docxId,
					name: 'docx',
					storageKey: workspaceSkillKey(workspaceId, docxId),
					isFolder: true,
				}

				it('lists the prefix, writes every entry under skills/<name>/ preserving subdirs', async () => {
					mockResults.select = [folderRow]
					storage.list.mockResolvedValueOnce([
						`${prefix}SKILL.md`,
						`${prefix}reference/style.md`,
						`${prefix}scripts/build.sh`,
					])
					storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

					const result = await manager.pullWorkspaceSkillsForAgent(
						actorId,
						workspaceId,
						'/tmp/agent',
					)

					expect(result.pulled).toBe(1)
					expect(result.failures).toEqual([])
					expect(storage.list).toHaveBeenCalledWith(prefix)
					expect(storage.get).toHaveBeenCalledTimes(3)
					expect(storage.get).toHaveBeenCalledWith(
						workspaceSkillFileKey(workspaceId, docxId, 'SKILL.md'),
					)
					expect(storage.get).toHaveBeenCalledWith(
						workspaceSkillFileKey(workspaceId, docxId, 'reference/style.md'),
					)
					expect(storage.get).toHaveBeenCalledWith(
						workspaceSkillFileKey(workspaceId, docxId, 'scripts/build.sh'),
					)
					expect(writeFile).toHaveBeenCalledWith(
						join('/tmp/agent/skills/docx/SKILL.md'),
						expect.any(Buffer),
					)
					expect(writeFile).toHaveBeenCalledWith(
						join('/tmp/agent/skills/docx/reference/style.md'),
						expect.any(Buffer),
					)
					expect(writeFile).toHaveBeenCalledWith(
						join('/tmp/agent/skills/docx/scripts/build.sh'),
						expect.any(Buffer),
					)
					// mkdir is called for the subdirs so writeFile doesn't ENOENT
					expect(mkdir).toHaveBeenCalledWith(join('/tmp/agent/skills/docx/reference'), {
						recursive: true,
					})
					expect(mkdir).toHaveBeenCalledWith(join('/tmp/agent/skills/docx/scripts'), {
						recursive: true,
					})
				})

				it('fires agent_skill_file_read once per bundled file with is_folder=true', async () => {
					mockResults.select = [folderRow]
					storage.list.mockResolvedValueOnce([`${prefix}SKILL.md`, `${prefix}reference/style.md`])
					storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

					await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

					expect(capturePosthogEventMock).toHaveBeenCalledTimes(2)
					expect(capturePosthogEventMock).toHaveBeenCalledWith(
						'agent_skill_file_read',
						actorId,
						expect.objectContaining({
							workspace_id: workspaceId,
							actor_id: actorId,
							skill_id: docxId,
							is_folder: true,
							file_path: 'SKILL.md',
						}),
					)
					expect(capturePosthogEventMock).toHaveBeenCalledWith(
						'agent_skill_file_read',
						actorId,
						expect.objectContaining({
							skill_id: docxId,
							is_folder: true,
							file_path: 'reference/style.md',
						}),
					)
				})

				it('records a per-skill failure when the prefix is empty (partial-write guard)', async () => {
					// A folder-skill row with no S3 entries means a prior replace
					// flow crashed mid-upload. We surface this as a per-skill
					// failure rather than silently booting with an empty skill.
					mockResults.select = [folderRow]
					storage.list.mockResolvedValueOnce([])

					const result = await manager.pullWorkspaceSkillsForAgent(
						actorId,
						workspaceId,
						'/tmp/agent',
					)

					expect(result.pulled).toBe(0)
					expect(result.failures).toHaveLength(1)
					expect(result.failures[0]?.name).toBe('docx')
					expect(writeFile).not.toHaveBeenCalled()
					expect(capturePosthogEventMock).not.toHaveBeenCalled()
				})

				it('isolates a per-entry storage.get failure to the affected skill', async () => {
					// One bad object inside a folder skill must NOT crash the
					// whole pull — other attached skills still hydrate. The bad
					// folder is recorded as a failure so operators see it.
					const otherSingleFile = {
						id: deployCheckId,
						name: 'deploy-check',
						storageKey: workspaceSkillKey(workspaceId, deployCheckId),
						isFolder: false,
					}
					mockResults.select = [folderRow, otherSingleFile]
					storage.list.mockResolvedValueOnce([`${prefix}SKILL.md`, `${prefix}reference/style.md`])
					storage.get.mockImplementation(async (key: string) => {
						if (key === workspaceSkillFileKey(workspaceId, docxId, 'reference/style.md')) {
							throw new Error('NoSuchKey')
						}
						return Buffer.from('body', 'utf-8')
					})

					const result = await manager.pullWorkspaceSkillsForAgent(
						actorId,
						workspaceId,
						'/tmp/agent',
					)

					expect(result.pulled).toBe(1)
					expect(result.failures).toHaveLength(1)
					expect(result.failures[0]?.name).toBe('docx')
					// deploy-check single-file skill still hydrates
					expect(writeFile).toHaveBeenCalledWith(
						join('/tmp/agent/skills/deploy-check/SKILL.md'),
						expect.any(Buffer),
					)
				})

				it('respects the agent-local wins collision rule for folder skills', async () => {
					mockResults.select = [folderRow]
					const existingFolder = join('/tmp/agent/skills/docx')
					;(stat as ReturnType<typeof vi.fn>).mockImplementation(async (path: string) => {
						if (path === existingFolder) {
							return { isDirectory: () => true } as { isDirectory: () => boolean }
						}
						throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
					})

					const result = await manager.pullWorkspaceSkillsForAgent(
						actorId,
						workspaceId,
						'/tmp/agent',
					)

					expect(result.pulled).toBe(0)
					expect(result.skipped).toBe(1)
					expect(storage.list).not.toHaveBeenCalled()
					expect(storage.get).not.toHaveBeenCalled()
					expect(writeFile).not.toHaveBeenCalled()
					expect(capturePosthogEventMock).not.toHaveBeenCalled()
				})
			})

			describe('workspace_skill_loaded emission', () => {
				it('fires once per successfully-pulled skill with the sessionId option', async () => {
					mockResults.select = [
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
						{
							id: prReviewId,
							name: 'pr-review',
							storageKey: workspaceSkillKey(workspaceId, prReviewId),
							isFolder: false,
						},
					]
					storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

					await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent', {
						sessionId: 'sess-42',
					})

					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledTimes(2)
					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledWith({
						workspaceId,
						agentActorId: actorId,
						skillName: 'deploy-check',
						sessionId: 'sess-42',
					})
					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledWith({
						workspaceId,
						agentActorId: actorId,
						skillName: 'pr-review',
						sessionId: 'sess-42',
					})
				})

				it('passes sessionId=null when the option is omitted', async () => {
					mockResults.select = [
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
					]
					storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

					await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent')

					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledWith(
						expect.objectContaining({ sessionId: null }),
					)
				})

				it('does not fire for skipped skills (agent-local wins) or failed pulls', async () => {
					const existingFolder = join('/tmp/agent/skills/deploy-check')
					;(stat as ReturnType<typeof vi.fn>).mockImplementation(async (path: string) => {
						if (path === existingFolder) {
							return { isDirectory: () => true } as { isDirectory: () => boolean }
						}
						throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
					})
					mockResults.select = [
						{
							id: deployCheckId,
							name: 'deploy-check',
							storageKey: workspaceSkillKey(workspaceId, deployCheckId),
							isFolder: false,
						},
						{
							id: prReviewId,
							name: 'pr-review',
							storageKey: workspaceSkillKey(workspaceId, prReviewId),
							isFolder: false,
						},
					]
					storage.get.mockRejectedValue(new Error('NoSuchKey'))

					await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent', {
						sessionId: 'sess-42',
					})

					// deploy-check skipped (agent-local wins), pr-review failed —
					// neither should emit workspace_skill_loaded.
					expect(trackWorkspaceSkillLoadedMock).not.toHaveBeenCalled()
				})

				it('fires exactly once per folder skill (not per bundled file)', async () => {
					mockResults.select = [
						{
							id: docxId,
							name: 'docx',
							storageKey: workspaceSkillKey(workspaceId, docxId),
							isFolder: true,
						},
					]
					const prefix = workspaceSkillPrefix(workspaceId, docxId)
					storage.list.mockResolvedValueOnce([
						`${prefix}SKILL.md`,
						`${prefix}reference/style.md`,
						`${prefix}scripts/build.sh`,
					])
					storage.get.mockResolvedValue(Buffer.from('body', 'utf-8'))

					await manager.pullWorkspaceSkillsForAgent(actorId, workspaceId, '/tmp/agent', {
						sessionId: 'sess-42',
					})

					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledTimes(1)
					expect(trackWorkspaceSkillLoadedMock).toHaveBeenCalledWith({
						workspaceId,
						agentActorId: actorId,
						skillName: 'docx',
						sessionId: 'sess-42',
					})
				})
			})
		})
	})
})
