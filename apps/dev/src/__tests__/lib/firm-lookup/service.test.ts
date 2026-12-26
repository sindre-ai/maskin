import '../../../lib/prospekt'
import type { LookupDebit } from '@prospekt/api/firm-lookup/debit'
import { createFixtureAdapter } from '@prospekt/api/firm-lookup/fixture-adapter'
import {
	type FirmReadResult,
	type FirmWithheld,
	LookupRefused,
	WITHHELD_MESSAGE,
	createFirmLookupService,
} from '@prospekt/api/firm-lookup/service'
import { describe, expect, it, vi } from 'vitest'

const ctx = { workspaceId: 'ws-1', actorId: 'actor-1' }
const allow: LookupDebit = { charge: vi.fn(async () => ({ ok: true as const })) }

function service(debit: LookupDebit = allow) {
	return createFirmLookupService({
		adapter: createFixtureAdapter(undefined, () => new Date('2026-12-06T00:00:00Z')),
		debit,
	})
}

const base = { page: 1, page_size: 20 }

describe('find firms', () => {
	it('leaves out advertising-protected firms and firms where the flag is missing', async () => {
		const res = await service().findFirms(base, ctx)
		const numbers = res.firms.map((f) => f.cvr_number.value)
		expect(numbers).not.toContain('99000003') // protected: true
		expect(numbers).not.toContain('99000004') // flag missing
		expect(numbers).toContain('99000001')
		expect(res.firms.every((f) => f.contactable)).toBe(true)
	})

	it('counts the total without protected or unknown firms, so paging is right', async () => {
		const all = await service().findFirms(base, ctx)
		const paged = await service().findFirms({ page: 2, page_size: 2 }, ctx)
		expect(paged.total).toBe(all.total)
		expect(paged.firms).toHaveLength(Math.min(2, Math.max(all.total - 2, 0)))
	})

	it('filters by industry code prefix, employee band, postcode range, legal form and name', async () => {
		const bySector = await service().findFirms({ ...base, industry_code: '62' }, ctx)
		expect(bySector.firms.map((f) => f.cvr_number.value)).toEqual(['99000001'])

		const byBand = await service().findFirms({ ...base, employee_band: ['100-199'] }, ctx)
		expect(byBand.firms.map((f) => f.cvr_number.value)).toEqual(['99000002'])

		const byPostcode = await service().findFirms(
			{ ...base, postcode_from: 8000, postcode_to: 8999 },
			ctx,
		)
		expect(byPostcode.firms.map((f) => f.cvr_number.value).sort()).toEqual(['99000001', '99000005'])

		const byForm = await service().findFirms({ ...base, legal_form: ['as'] }, ctx)
		expect(byForm.firms.map((f) => f.cvr_number.value)).toEqual(['99000002'])

		const byName = await service().findFirms({ ...base, name: 'nordlys software' }, ctx)
		expect(byName.firms.map((f) => f.cvr_number.value)).toEqual(['99000001'])
	})

	it('filters by status and company age', async () => {
		const dissolved = await service().findFirms({ ...base, status: 'OPLØST' }, ctx)
		expect(dissolved.firms.map((f) => f.cvr_number.value)).toEqual(['99000006'])

		const old = await service().findFirms({ ...base, min_age_years: 20 }, ctx)
		expect(old.firms.map((f) => f.cvr_number.value).sort()).toEqual(['99000002', '99000005'])
	})

	it('shows two employee bands the register disagrees on as conflicting, with both candidates', async () => {
		const res = await service().findFirms({ ...base, name: 'midtjysk' }, ctx)
		const band = res.firms[0]?.employee_band
		expect(band?.confidence).toBe('conflicting')
		expect(band?.value).toBeNull()
		expect(band?.candidates).toEqual(['50-99', '20-49'])
	})

	it('stamps every value with source and fetched-on date', async () => {
		const res = await service().findFirms({ ...base, name: 'nordlys' }, ctx)
		const firm = res.firms[0]
		for (const value of Object.values(firm ?? {})) {
			if (typeof value === 'object' && value !== null && 'source' in value) {
				expect(value.source).toBe('register_sample')
				expect(value.fetched_on).toBe('2026-12-06T00:00:00.000Z')
			}
		}
		expect(firm?.legal_form_class.confidence).toBe('derived')
	})

	it('drops a protected firm even when an adapter lets it through', async () => {
		const real = createFixtureAdapter()
		const leaky = {
			...real,
			async findFirms(s: Parameters<typeof real.findFirms>[0]) {
				const page = await real.findFirms({ ...s, only_not_advertising_protected: true })
				const protectedFirm = await real.getFirm('99000003')
				return { ...page, firms: [...page.firms, protectedFirm as never] }
			},
		}
		const res = await createFirmLookupService({ adapter: leaky, debit: allow }).findFirms(base, ctx)
		expect(res.firms.map((f) => f.cvr_number.value)).not.toContain('99000003')
	})
})

describe('get firm', () => {
	it('returns owners and management as two lists, with the main phone as a main line', async () => {
		const firm = (await service().getFirm('99000001', ctx)) as FirmReadResult | null
		expect(firm?.contactable).toBe(true)
		expect(firm?.main_phone).toMatchObject({ value: '70000001', kind: 'main_line' })
		expect(firm).not.toHaveProperty('owners_and_management')
		expect(firm?.owners).toHaveLength(2)
		expect(firm?.management).toHaveLength(1)
		const director = firm?.management[0]
		expect(director?.name.value).toBe('Anna Example')
		expect(director?.role.value).toBe('DIREKTØR')
		expect(director?.role_plain.value).toBe('Managing director')
		expect(director?.since.value).toBe('2014-03-01')
		expect(director).not.toHaveProperty('ownership_percent')
	})

	it('returns each owner with kind, role words and the share as a range', async () => {
		const firm = (await service().getFirm('99000001', ctx)) as FirmReadResult | null
		const owner = firm?.owners.find((p) => p.name.value === 'Anna Example')
		expect(owner?.kind.value).toBe('person')
		expect(owner?.role.value).toBe('EJER')
		expect(owner?.role_plain.value).toBe('Owner')
		expect(owner?.ownership_percent.value).toBeNull()
		expect(owner?.ownership_percent.missing).toBeUndefined()
		expect(owner?.ownership_percent.range).toEqual({ low: 50, high: 66.67 })
		expect(owner?.ownership_percent.confidence).toBe('derived')
	})

	it('returns a real share as a value, a company owner as kind company, and no share as missing', async () => {
		const holding = (await service().getFirm('99000002', ctx)) as FirmReadResult | null
		expect(holding?.owners[0]?.kind.value).toBe('company')
		expect(holding?.owners[0]?.ownership_percent.value).toBe(100)
		expect(holding?.management.map((p) => p.role_plain.value)).toEqual([
			'Managing director',
			'Auditor',
		])
		const noShare = (await service().getFirm('99000005', ctx)) as FirmReadResult | null
		const share = noShare?.owners[0]?.ownership_percent
		expect(share?.value).toBeNull()
		expect(share?.missing).toBe(true)
		expect(share?.range).toBeUndefined()
	})

	it('never returns a kind of unknown', async () => {
		for (const cvr of ['99000001', '99000002', '99000005']) {
			const firm = await service().getFirm(cvr, ctx)
			expect(JSON.stringify(firm)).not.toContain('unknown')
		}
	})

	it('returns only the register number, the flag, the date and a plain line for a protected firm', async () => {
		const firm = await service().getFirm('99000003', ctx)
		expect(firm).toEqual({
			withheld: true,
			contactable: false,
			cvr_number: expect.objectContaining({ value: '99000003' }),
			advertising_protected: expect.objectContaining({ value: true, confidence: 'stated' }),
			read_on: '2026-12-06T00:00:00.000Z',
			message: WITHHELD_MESSAGE,
		})
		expect(Object.keys(firm ?? {}).sort()).toEqual([
			'advertising_protected',
			'contactable',
			'cvr_number',
			'message',
			'read_on',
			'withheld',
		])
		const text = JSON.stringify(firm)
		for (const leaked of ['Skyggen', '70000003', 'main_phone', 'owners', 'management'])
			expect(text).not.toContain(leaked)
	})

	it('returns the same withheld answer when the flag is missing', async () => {
		const firm = await service().getFirm('99000004', ctx)
		expect(firm).toMatchObject({ withheld: true, contactable: false, message: WITHHELD_MESSAGE })
		expect((firm as FirmWithheld).advertising_protected.missing).toBe(true)
		expect(Object.keys(firm ?? {}).sort()).toEqual([
			'advertising_protected',
			'contactable',
			'cvr_number',
			'message',
			'read_on',
			'withheld',
		])
		expect(JSON.stringify(firm)).not.toContain('Ukendt')
	})

	it('withholds even when the adapter returns full detail for a protected firm', async () => {
		const full = await createFixtureAdapter().getFirm('99000003')
		const adapter = { ...createFixtureAdapter(), getFirm: async () => full }
		const firm = await createFirmLookupService({ adapter, debit: allow }).getFirm('99000003', ctx)
		expect(firm).toMatchObject({ withheld: true })
		expect(JSON.stringify(firm)).not.toContain('Skyggen')
	})

	it('returns conflicting phones with every candidate', async () => {
		const firm = (await service().getFirm('99000005', ctx)) as FirmReadResult | null
		expect(firm?.main_phone.confidence).toBe('conflicting')
		expect(firm?.main_phone.candidates).toEqual(['70000005', '70000555'])
	})

	it('returns null for an unknown number', async () => {
		expect(await service().getFirm('12345678', ctx)).toBeNull()
	})
})

describe('the per-call debit', () => {
	it('is charged once per call, with the call name and call id', async () => {
		const charge = vi.fn(async () => ({ ok: true as const }))
		const s = service({ charge })
		await s.findFirms(base, { ...ctx, callId: 'call-1' })
		await s.getFirm('99000001', { ...ctx, callId: 'call-2' })
		expect(charge).toHaveBeenCalledTimes(2)
		expect(charge).toHaveBeenNthCalledWith(1, {
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			call: 'find_firms',
			callId: 'call-1',
		})
		expect(charge).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ call: 'get_firm', callId: 'call-2' }),
		)
	})

	it('stops the lookup when the debit refuses, and runs nothing', async () => {
		const adapter = createFixtureAdapter()
		const spy = vi.spyOn(adapter, 'findFirms')
		const s = createFirmLookupService({
			adapter,
			debit: { charge: async () => ({ ok: false, message: 'Out of lookups. Top up here.' }) },
		})
		await expect(s.findFirms(base, ctx)).rejects.toBeInstanceOf(LookupRefused)
		expect(spy).not.toHaveBeenCalled()
	})
})
