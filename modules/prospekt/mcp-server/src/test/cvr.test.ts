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

function statusFilter(params: Parameters<typeof buildFindQuery>[0]): unknown {
	const q = buildFindQuery(params) as { query: { bool: { filter: Record<string, unknown>[] } } }
	return q.query.bool.filter.find((f) => JSON.stringify(f).includes(FIELDS.status))
}

test('find query: no status asks for active firms, in the lowercase words the register indexes', () => {
	const active = { terms: { [FIELDS.status]: ['normal', 'aktiv'] } }
	assert.deepEqual(statusFilter({}), active)
	assert.deepEqual(statusFilter({ status: 'active' }), active)
	assert.deepEqual(statusFilter({ legal_form: ['aps', 'as'], name: 'staal' }), active)
})

test('find query: a status asked for by name is matched as the register indexes it', () => {
	assert.deepEqual(statusFilter({ status: 'NORMAL' }), { terms: { [FIELDS.status]: ['normal'] } })
	assert.deepEqual(statusFilter({ status: 'OPLØSTEFTERFUSION' }), {
		terms: { [FIELDS.status]: ['opløstefterfusion'] },
	})
	assert.deepEqual(statusFilter({ status: 'Opløst efter fusion' }), {
		terms: { [FIELDS.status]: ['opløstefterfusion'] },
	})
	assert.deepEqual(statusFilter({ status: 'Ophørt' }), { terms: { [FIELDS.status]: ['ophørt'] } })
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

test('company detail: owners and management are two lists, with role, since and share', () => {
	const c = readCompanyDetail(DOC, '2026-12-02T10:00:00.000Z')
	assert.ok(c)
	const director = c.management.find((p) => p.name.value === 'Anna Hansen')
	assert.equal(director?.role.value, 'DIREKTØR')
	assert.equal(director?.role_plain.value, 'Managing director')
	assert.equal(director?.role_plain.confidence, 'derived')
	assert.equal(director?.since.value, '2008-05-01')
	assert.equal(director?.kind.value, 'person')
	const owner = c.owners.find((p) => p.name.value === 'Anna Hansen')
	// 60 is not one of the register's interval limits, so it is a real share.
	assert.equal(owner?.ownership_percent.value, 60)
	assert.equal(owner?.ownership_percent.range, undefined)
	// The register gave no role word for the owner, so the raw word is missing and the plain word says Owner.
	assert.equal(owner?.role.missing, true)
	assert.equal(owner?.role_plain.value, 'Owner')
	// The holding company's share ended in 2020, so it is not listed.
	for (const list of [c.owners, c.management]) {
		assert.equal(
			list.some((p) => p.name.value === 'Hansen Holding ApS'),
			false,
		)
	}
})

/** One participant with one ownership attribute or function, for the share and role tests. */
function docWith(participants: unknown[]) {
	return {
		_source: { Vrvirksomhed: { cvrNummer: 24256790, deltagerRelation: participants } },
	}
}
const period = { gyldigFra: '2000-01-01', gyldigTil: null }
function participant(
	enhedstype: string | undefined,
	navn: string,
	attributes: Array<[string, string]>,
	organisation = 'EJERREGISTER',
) {
	return {
		deltager: { enhedstype, navne: [{ navn, periode: period }] },
		organisationer: [
			{
				organisationsNavn: [{ navn: organisation }],
				medlemsData: [
					{
						attributter: attributes.map(([type, vaerdi]) => ({
							type,
							vaerdier: [{ vaerdi, periode: period }],
						})),
					},
				],
			},
		],
	}
}
const NOW = '2026-12-22T10:00:00.000Z'

test('ownership share: the bottom of a register interval is a range, never a single number', () => {
	// Novo Holdings holds about 28 percent of Novo Nordisk's capital. The feed gave 25.
	const c = readCompanyDetail(
		docWith([participant('VIRKSOMHED', 'Novo Holdings A/S', [['EJERANDEL_PROCENT', '0.25']])]),
		NOW,
	)
	assert.ok(c)
	const share = c.owners[0]?.ownership_percent
	assert.equal(share?.value, null)
	assert.equal(share?.missing, undefined)
	assert.deepEqual(share?.range, { low: 25, high: 33.33 })
	assert.equal(share?.confidence, 'derived')
	assert.match(share?.note ?? '', /bottom of the interval/)
	assert.equal(share?.source, 'virk_cvr')
	assert.equal(share?.fetched_on, NOW)
})

test('ownership share: every register interval limit maps to the next one up', () => {
	const high = (fraction: string) =>
		readCompanyDetail(docWith([participant('PERSON', 'A', [['EJERANDEL_PROCENT', fraction]])]), NOW)
			?.owners[0]?.ownership_percent.range
	assert.deepEqual(high('0.05'), { low: 5, high: 10 })
	assert.deepEqual(high('0.2'), { low: 20, high: 25 })
	assert.deepEqual(high('0.3333'), { low: 33.33, high: 50 })
	assert.deepEqual(high('0.5'), { low: 50, high: 66.67 })
	assert.deepEqual(high('0.6667'), { low: 66.67, high: 90 })
	assert.deepEqual(high('0.9'), { low: 90, high: 100 })
})

test('ownership share: 100 percent is exact, and a number that is no interval limit is exact', () => {
	const share = (fraction: string) =>
		readCompanyDetail(docWith([participant('PERSON', 'A', [['EJERANDEL_PROCENT', fraction]])]), NOW)
			?.owners[0]?.ownership_percent
	assert.equal(share('1')?.value, 100)
	assert.equal(share('1')?.range, undefined)
	assert.equal(share('0.37')?.value, 37)
})

test('ownership share: when the register gives a low and a high, both are shown', () => {
	const c = readCompanyDetail(
		docWith([
			participant('PERSON', 'A', [
				['EJERANDEL_PROCENT_MIN', '0.25'],
				['EJERANDEL_PROCENT_MAX', '0.3333'],
			]),
		]),
		NOW,
	)
	const share = c?.owners[0]?.ownership_percent
	assert.equal(share?.value, null)
	assert.deepEqual(share?.range, { low: 25, high: 33.33 })
	assert.equal(share?.confidence, 'stated')
})

test('ownership share: an owner with no share is marked missing, not zero', () => {
	const c = readCompanyDetail(docWith([participant('PERSON', 'A', [['FUNKTION', 'EJER']])]), NOW)
	const share = c?.owners[0]?.ownership_percent
	assert.equal(share?.value, null)
	assert.equal(share?.missing, true)
	assert.match(share?.note ?? '', /does not give/)
})

test('auditor and board members are management, with the plain word next to the raw word', () => {
	const c = readCompanyDetail(
		docWith([
			participant('VIRKSOMHED', 'Revisor A/S', [['FUNKTION', 'REVISION']], 'REVISION'),
			participant('PERSON', 'Bo Bestyrelse', [['FUNKTION', 'BESTYRELSESMEDLEM']], 'LEDELSESORGAN'),
			participant('PERSON', 'Sofie Særord', [['FUNKTION', 'MYSTISK']], 'LEDELSESORGAN'),
		]),
		NOW,
	)
	assert.ok(c)
	assert.equal(c.owners.length, 0)
	const [auditor, board, odd] = c.management
	assert.equal(auditor?.role.value, 'REVISION')
	assert.equal(auditor?.role_plain.value, 'Auditor')
	assert.equal(board?.role.value, 'BESTYRELSESMEDLEM')
	assert.equal(board?.role_plain.value, 'Board member')
	// Words seen in the live answers for small firms: the founder word is plural, the chief executive is abbreviated.
	const live = readCompanyDetail(
		docWith([
			participant('PERSON', 'Stifter Person', [['FUNKTION', 'STIFTERE']], 'STIFTERE'),
			participant('PERSON', 'Chef Person', [['FUNKTION', 'ADM. DIR.']], 'LEDELSESORGAN'),
		]),
		NOW,
	)
	assert.equal(live?.management[0]?.role_plain.value, 'Founder')
	assert.equal(live?.management[1]?.role_plain.value, 'Chief executive')
	// A word we have no plain form for keeps the raw word and says so.
	assert.equal(odd?.role.value, 'MYSTISK')
	assert.equal(odd?.role_plain.missing, true)
	assert.match(odd?.role_plain.note ?? '', /No plain wording/)
})

test('kind is person or company, and missing with a reason when the register does not say', () => {
	const c = readCompanyDetail(
		docWith([
			participant('PERSON', 'P', [['FUNKTION', 'DIREKTØR']], 'LEDELSESORGAN'),
			participant('VIRKSOMHED', 'C', [['FUNKTION', 'DIREKTØR']], 'LEDELSESORGAN'),
			participant('ANDEN DELTAGER', 'Stiftelsen', [['FUNKTION', 'DIREKTØR']], 'LEDELSESORGAN'),
			participant(undefined, 'Uden type', [['FUNKTION', 'DIREKTØR']], 'LEDELSESORGAN'),
		]),
		NOW,
	)
	assert.ok(c)
	const [person, company, other, none] = c.management
	assert.equal(person?.kind.value, 'person')
	assert.equal(company?.kind.value, 'company')
	assert.equal(other?.kind.value, null)
	assert.equal(other?.kind.missing, true)
	assert.match(other?.kind.note ?? '', /ANDEN DELTAGER/)
	assert.equal(none?.kind.missing, true)
	assert.match(none?.kind.note ?? '', /does not say/)
	// No row carries the old "unknown" word.
	assert.equal(JSON.stringify(c).includes('"unknown"'), false)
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
	assert.deepEqual(c.owners, [])
	assert.deepEqual(c.management, [])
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
