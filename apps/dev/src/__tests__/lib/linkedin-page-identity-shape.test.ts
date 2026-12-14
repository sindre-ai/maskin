import { __resetLinkedInMcpRegistryForTests, instanceSlug } from '@maskin/mcp/linkedin'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enumerateLinkedInIdentitiesAndRegister } from '../../lib/integrations/providers/linkedin-unipile/enumeration'
import { readPageIdentity } from '../../lib/integrations/providers/linkedin-unipile/fan-out'
import type { LinkedInClient } from '../../lib/integrations/providers/linkedin-unipile/unipile-client'

/**
 * The live Unipile v2 `GET /linkedin/company/pages` returns `object`, `id`,
 * `name`, `mailbox_id` and `messaging_enabled` only. The v1 shape also carried
 * `object_urn` and `public_identifier`. The R11-A fixture (and the in-process
 * mock) pinned the v1 shape, so every page was silently skipped in production
 * while the suite stayed green. These tests pin the v2 body the live API
 * actually sends, so that class of drift fails here.
 */

const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'
const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111'

describe('readPageIdentity', () => {
	it('reads the live v2 CompanyPage shape: derives the URN and slug from id', () => {
		expect(
			readPageIdentity({
				object: 'CompanyPage',
				id: '130474200',
				name: 'Maskin',
				mailbox_id: '101930272',
				messaging_enabled: true,
			}),
		).toEqual({
			type: 'company_page',
			identityUrn: 'urn:li:organization:130474200',
			identitySlug: '130474200',
			displayName: 'Maskin',
			mailboxId: '101930272',
			messagingEnabled: true,
		})
	})

	it('still reads the older v1 shape and keeps its exact URN and slug', () => {
		expect(
			readPageIdentity({
				object: 'ManagedCompanyPage',
				provider_id: '11111',
				object_urn: 'urn:li:organization:11111',
				public_identifier: 'maskinio',
				name: 'Maskin',
				mailbox_id: 'mailbox-maskinio',
				messaging_enabled: false,
			}),
		).toEqual({
			type: 'company_page',
			identityUrn: 'urn:li:organization:11111',
			identitySlug: 'maskinio',
			displayName: 'Maskin',
			mailboxId: null,
			messagingEnabled: false,
		})
	})

	it('drops a row with neither id nor provider_id', () => {
		expect(readPageIdentity({ object: 'CompanyPage', name: 'No id' })).toBeNull()
	})
})

describe('enumerateLinkedInIdentitiesAndRegister with the v2 page shape', () => {
	beforeEach(() => {
		__resetLinkedInMcpRegistryForTests()
	})

	afterEach(() => {
		__resetLinkedInMcpRegistryForTests()
	})

	it('registers a page instance from a v2 page row', async () => {
		const client = {
			getProfile: async () => ({
				status: 200,
				headers: {},
				body: {
					object: 'UserProfile',
					provider_id: 'seb-suffix',
					public_identifier: 'sebastianbille',
					display_name: 'Sebastian Bille',
				},
			}),
			getManagedCompanyPages: async () => ({
				status: 200,
				headers: {},
				body: {
					data: [
						{
							object: 'CompanyPage',
							id: '130474200',
							name: 'Maskin',
							mailbox_id: '101930272',
							messaging_enabled: true,
						},
					],
				},
			}),
		} as unknown as LinkedInClient

		const result = await enumerateLinkedInIdentitiesAndRegister(
			{
				unipileAccountId: 'acc-1',
				workspaceId: WORKSPACE_ID,
				actorId: ACTOR_ID,
				integrationId: INTEGRATION_ID,
			},
			{ client },
		)

		expect(result.unipileAccSlug).toBe('sebastianbille')
		expect(result.instances.map((cfg) => instanceSlug(cfg)).sort()).toEqual([
			'linkedin-sebastianbille-130474200',
			'linkedin-sebastianbille-personal',
		])
		const page = result.instances.find((cfg) => cfg.identityType === 'company_page')
		expect(page?.identityUrn).toBe('urn:li:organization:130474200')
		expect(page?.mailboxId).toBe('101930272')
		expect(page?.messagingEnabled).toBe(true)
	})
})
