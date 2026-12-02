import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	CvrFeed,
	FIELDS,
	FeedError,
	bandCode,
	buildFindQuery,
	buildGetQuery,
	normaliseDomain,
	readCompanyDetail,
} from '../cvr.js'

// A document shaped like the CVR-Indeks catalogue describes it. Not live output: the login
// does not exist yet, so field names are unchecked against the real feed.
const DOC = {
	_source: {
		Vrvirksomhed: {
			cvrNummer: 12345678,
			reklamebeskyttet: false,
			virksomhedMetadata: {
				nyesteNavn: { navn: 'Test Staal ApS' },
				nyesteBeliggenhedsadresse: {
					vejnavn: 'Havnegade',
					husnummerFra: 4,
					postnummer: 2100,
					postdistrikt: 'København Ø',
				},
				nyesteVirksomhedsform: { virksomhedsformkode: 80, langBeskrivelse: 'Anpartsselskab' },
				nyesteHovedbranche: {
					branchekode: '251100',
					branchetekst: 'Fremstilling af metalkonstruktioner',
				},
				sammensatStatus: 'NORMAL',
				stiftelsesDato: '2008-05-01',
				nyesteErstMaanedsbeskaeftigelse: { intervalKodeAntalAnsatte: 'ANTAL_20_49' },
				nyesteAarsbeskaeftigelse: { intervalKodeAntalAnsatte: 'ANTAL_10_19' },
			},
			telefonNummer: [
				{ kontaktoplysning: '33112233', periode: { gyldigFra: '2010-01-01', gyldigTil: null } },
				{
					kontaktoplysning: '11111111',
					periode: { gyldigFra: '2000-01-01', gyldigTil: '2009-01-01' },
				},
			],
			hjemmeside: [
				{
					kontaktoplysning: 'https://www.teststaal.dk/',
					periode: { gyldigFra: '2015-01-01', gyldigTil: null },
				},
			],
			deltagerRelation: [
				{
					deltager: {
						enhedstype: 'PERSON',
						navne: [{ navn: 'Anna Hansen', periode: { gyldigFra: '2008-05-01', gyldigTil: null } }],
					},
					organisationer: [
						{
							hovedtype: 'LEDELSESORGAN',
							organisationsNavn: [{ navn: 'direktion' }],
							medlemsData: [
								{
									attributter: [
										{
											type: 'FUNKTION',
											vaerdier: [
												{
													vaerdi: 'DIREKTØR',
													periode: { gyldigFra: '2008-05-01', gyldigTil: null },
												},
											],
										},
									],
								},
							],
						},
						{
							hovedtype: 'REGISTER',
							organisationsNavn: [{ navn: 'EJERREGISTER' }],
							medlemsData: [
								{
									attributter: [
										{
											type: 'EJERANDEL_PROCENT',
											vaerdier: [
												{ vaerdi: '0.6', periode: { gyldigFra: '2012-03-01', gyldigTil: null } },
											],
										},
									],
								},
							],
						},
					],
				},
				{
					deltager: {
						enhedstype: 'VIRKSOMHED',
						navne: [
							{ navn: 'Hansen Holding ApS', periode: { gyldigFra: '2012-03-01', gyldigTil: null } },
						],
					},
					organisationer: [
						{
							organisationsNavn: [{ navn: 'EJERREGISTER' }],
							medlemsData: [
								{
									attributter: [
										{
											type: 'EJERANDEL_PROCENT',
											vaerdier: [
												{
													vaerdi: '0.4',
													periode: { gyldigFra: '2012-03-01', gyldigTil: '2020-01-01' },
												},
											],
										},
									],
								},
							],
						},
					],
				},
			],
		},
	},
}

test('band codes follow the register interval form', () => {
	assert.equal(bandCode('10-19'), 'ANTAL_10_19')
	assert.equal(bandCode('1000+'), 'ANTAL_1000_PLUS')
	assert.throws(() => bandCode('12-30'))
})

test('find query: filters, no advertising-protected by default, paging', () => {
	const q = buildFindQuery(
		{
			industry_code: '25',
			employee_band: ['10-19', '20-49'],
			postcodes: [2100],
			legal_form: ['aps', 'as'],
			name: 'staal',
			page: 3,
			page_size: 10,
		},
		new Date('2026-12-02T00:00:00Z'),
	) as { from: number; size: number; query: { bool: { filter: unknown[]; must_not: unknown[] } } }
	assert.equal(q.from, 20)
	assert.equal(q.size, 10)
	const text = JSON.stringify(q)
	assert.ok(text.includes('"prefix"'), 'a short industry code matches the group')
	assert.ok(text.includes('ANTAL_20_49'))
	assert.ok(
		text.includes('[80,60]') ||
			text.includes(
				'"terms":{"Vrvirksomhed.virksomhedMetadata.nyesteVirksomhedsform.virksomhedsformkode":[80,60]}',
			),
	)
	assert.deepEqual(q.query.bool.must_not, [{ term: { [FIELDS.advertisingProtected]: true } }])
})

test('find query: protection can be left in, and age maps to founded date bounds', () => {
	const q = buildFindQuery(
		{ exclude_advertising_protected: false, min_age_years: 5, max_age_years: 20 },
		new Date('2026-12-02T00:00:00Z'),
	) as { query: { bool: { filter: Record<string, unknown>[]; must_not: unknown[] } } }
	assert.deepEqual(q.query.bool.must_not, [])
	assert.deepEqual(q.query.bool.filter[0], {
		range: { [FIELDS.founded]: { lte: '2021-12-02', gte: '2006-12-02' } },
	})
})

test('find query: page size is capped and deep paging is refused', () => {
	assert.equal((buildFindQuery({ page_size: 500 }) as { size: number }).size, 50)
	assert.throws(() => buildFindQuery({ page: 9999, page_size: 50 }))
	assert.throws(() => buildFindQuery({ industry_code: 'abc' }))
	assert.throws(() => buildFindQuery({ legal_form: ['llc'] }))
})

test('get query: cvr must be 8 digits, domain is normalised', () => {
	assert.throws(() => buildGetQuery({ cvr: '123' }))
	assert.throws(() => buildGetQuery({ domain: 'not a domain' }))
	assert.equal(normaliseDomain('https://WWW.Example.dk/om-os?x=1'), 'example.dk')
})

test('company detail: values carry source, date and a confidence word', () => {
	const c = readCompanyDetail(DOC, '2026-12-02T10:00:00.000Z')
	assert.ok(c)
	assert.equal(c.cvr_number.value, '12345678')
	assert.equal(c.cvr_number.source, 'virk_cvr')
	assert.equal(c.cvr_number.fetched_on, '2026-12-02T10:00:00.000Z')
	assert.equal(c.cvr_number.confidence, 'stated')
	assert.equal(c.legal_form_class.value, 'aps')
	assert.equal(c.legal_form_class.confidence, 'derived')
	assert.equal(c.advertising_protected.value, false)
	assert.equal(c.industry_code.value, '251100')
	assert.equal(c.website.value, 'https://www.teststaal.dk/')
})

test('company detail: disagreeing employee intervals are conflicting, not merged', () => {
	const c = readCompanyDetail(DOC, '2026-12-02T10:00:00.000Z')
	assert.ok(c)
	assert.equal(c.employee_band.confidence, 'conflicting')
	assert.equal(c.employee_band.value, null)
	assert.deepEqual(c.employee_band.candidates, ['20-49', '10-19'])
})

test('company detail: main phone is current only and marked as a main line', () => {
	const c = readCompanyDetail(DOC, '2026-12-02T10:00:00.000Z')
	assert.ok(c)
	assert.equal(c.main_phone.value, '33112233')
	assert.equal(c.main_phone.kind, 'main_line')
})

test('company detail: owners and management with role, since and share', () => {
	const c = readCompanyDetail(DOC, '2026-12-02T10:00:00.000Z')
	assert.ok(c)
	const anna = c.owners_and_management.filter((p) => p.name.value === 'Anna Hansen')
	assert.equal(anna.length, 2)
	const director = anna.find((p) => p.role.value === 'DIREKTØR')
	assert.equal(director?.since.value, '2008-05-01')
	assert.equal(director?.kind, 'person')
	const owner = anna.find((p) => p.role.value === 'owner')
	assert.equal(owner?.ownership_percent?.value, 60)
	// The holding company's share ended in 2020, so it is not listed.
	assert.equal(
		c.owners_and_management.some((p) => p.name.value === 'Hansen Holding ApS'),
		false,
	)
})

test('missing values come back as missing, not invented', () => {
	const c = readCompanyDetail(
		{ _source: { Vrvirksomhed: { cvrNummer: 1 } } },
		'2026-12-02T10:00:00.000Z',
	)
	assert.ok(c)
	assert.equal(c.name.value, null)
	assert.equal(c.name.missing, true)
	assert.equal(c.advertising_protected.missing, true)
	assert.equal(c.main_phone.missing, true)
	assert.deepEqual(c.owners_and_management, [])
})

function feedWith(answer: () => Response, seen: { url?: string; init?: RequestInit } = {}) {
	return new CvrFeed(
		{ baseUrl: 'http://feed.test', username: 'user', password: 'pass' },
		{
			now: () => new Date('2026-12-02T10:00:00.000Z'),
			send: (async (url: string, init: RequestInit) => {
				seen.url = url
				seen.init = init
				return answer()
			}) as unknown as typeof fetch,
		},
	)
}

test('feed: sends basic auth to the search path and reads a page with a total', async () => {
	const seen: { url?: string; init?: RequestInit } = {}
	const feed = feedWith(() => Response.json({ hits: { total: { value: 41 }, hits: [DOC] } }), seen)
	const page = await feed.findCompanies({ industry_code: '251100', page_size: 20 })
	assert.equal(seen.url, 'http://feed.test/cvr-permanent/virksomhed/_search')
	const auth = (seen.init?.headers as Record<string, string>).authorization
	assert.equal(auth, `Basic ${Buffer.from('user:pass').toString('base64')}`)
	assert.equal(page.total, 41)
	assert.equal(page.companies.length, 1)
	assert.equal(page.has_more, true)
	assert.equal(page.fetched_on, '2026-12-02T10:00:00.000Z')
})

test('feed: a plain-number total from an older index also works', async () => {
	const feed = feedWith(() => Response.json({ hits: { total: 1, hits: [DOC] } }))
	const page = await feed.findCompanies({})
	assert.equal(page.total, 1)
	assert.equal(page.has_more, false)
})

test('feed: get by cvr returns the firm, an empty answer is found false', async () => {
	const some = await feedWith(() => Response.json({ hits: { total: 1, hits: [DOC] } })).getCompany({
		cvr: '12345678',
	})
	assert.equal(some.found, true)
	const none = await feedWith(() => Response.json({ hits: { total: 0, hits: [] } })).getCompany({
		cvr: '12345678',
	})
	assert.equal(none.found, false)
})

test('feed: get by domain compares the host, not a substring', async () => {
	const feed = feedWith(() => Response.json({ hits: { total: 1, hits: [DOC] } }))
	assert.equal((await feed.getCompany({ domain: 'teststaal.dk' })).found, true)
	assert.equal((await feed.getCompany({ domain: 'staal.dk' })).found, false)
})

test('feed: needs exactly one of cvr or domain', async () => {
	const feed = feedWith(() => Response.json({}))
	await assert.rejects(() => feed.getCompany({}))
	await assert.rejects(() => feed.getCompany({ cvr: '12345678', domain: 'a.dk' }))
})

test('feed: a refused login and a missing login are plain errors', async () => {
	await assert.rejects(
		() => feedWith(() => new Response('no', { status: 401 })).findCompanies({}),
		(err) => err instanceof FeedError && err.status === 401,
	)
	const noLogin = new CvrFeed({ baseUrl: 'http://feed.test', username: '', password: '' })
	await assert.rejects(() => noLogin.findCompanies({}), /not set/)
})
