import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contactBlocks, contactGap, contactSection } from '../contacts.js'
import { html, rig } from './helpers.js'

type Result = Record<string, unknown>
const asResult = (value: unknown) => value as Result

const person = (name: string, title: string, mail: string, phone: string) =>
	`<div class="staff-card"><h3>${name}</h3><p>${title}</p><a href="tel:${phone.replace(/ /g, '')}">${phone}</a><a href="mailto:${mail}">${mail}</a></div>`

/**
 * A contact page shaped like the one in the bug: a few staff cards in the article, an
 * administration block in a closed accordion, and further cards in the footer. Ten mailto links.
 */
const CONTACT_PAGE = `<html lang="da"><head><title>Kontakt os</title></head><body>
<header><nav><a href="/">Forside</a></nav></header>
<main><article><h1>Kontakt os</h1>
<p>Vi sidder klar til at hjaelpe dig med rådgivning om dit byggeprojekt, store som små.</p>
${person('Jette Klausen', 'Projektleder', 'jk@firma.example', '70 20 00 01')}
${person('Lars Nielsen', 'Konstruktør', 'ln@firma.example', '70 20 00 02')}
${person('Mette Holm', 'Arkitekt', 'mh@firma.example', '70 20 00 03')}
${person('Ole Dam', 'Rådgiver', 'od@firma.example', '70 20 00 04')}
</article></main>
<div class="accordion" style="display:none"><h2>Administration</h2>
<div class="card"><strong>Peter Werner</strong><span>Direktør</span>
<span>Telefon 24 27 59 69</span><a href="mailto:pw@firma.example">pw@firma.example</a></div>
<div class="card"><strong>Anne Bech</strong><span>Bogholder</span>
<a href="mailto:ab@firma.example">ab@firma.example</a></div></div>
<footer>${person('Kim Sand', 'Medarbejder', 'ks@firma.example', '70 20 00 05')}
<a href="mailto:info@firma.example">info@firma.example</a>
<a href="mailto:salg@firma.example">salg@firma.example</a>
<a href="mailto:support@firma.example">support@firma.example</a></footer>
</body></html>`

test('contact blocks list the director and phone for links the article text leaves out', () => {
	// What the article reader keeps: the four staff cards, none of the hidden or footer blocks.
	const text = 'Kontakt os\n\nJette Klausen jk@firma.example\n\nLars Nielsen ln@firma.example'
	const blocks = contactBlocks(CONTACT_PAGE, text)
	const director = blocks.find((b) => b.value === 'pw@firma.example')
	assert.ok(director)
	assert.match(director.block, /Peter Werner/)
	assert.match(director.block, /Direktør/)
	assert.match(director.block, /24 27 59 69/)
	// The block stops at the card: the next person is not in it.
	assert.doesNotMatch(director.block, /Anne Bech/)
})

test('a link whose address is already in the text is not listed again', () => {
	const text = 'Jette Klausen [jk@firma.example](mailto:jk@firma.example) 70 20 00 01'
	const values = contactBlocks(CONTACT_PAGE, text).map((b) => b.value)
	assert.ok(!values.includes('jk@firma.example'))
	assert.ok(!values.includes('70200001'))
	assert.ok(values.includes('ln@firma.example'))
})

test('a page whose text already holds every link adds nothing', () => {
	const page = '<html><body><p>Ring <a href="tel:+4512345678">12 34 56 78</a></p></body></html>'
	assert.equal(contactSection('Ring 12 34 56 78', page), '')
	assert.equal(contactGap(page, 'Ring 12 34 56 78'), 0)
})

test('contact gap counts the distinct links missing from the text', () => {
	assert.equal(contactGap(CONTACT_PAGE, 'Kontakt os'), 15)
})

test('web_read returns the managing director and the email links of a page the reader thins out', async () => {
	const r = rig({ 'https://firma.example/kontakt-os/': html(CONTACT_PAGE) })
	const { result } = await r.web.read({ url: 'https://firma.example/kontakt-os/' })
	const text = String(asResult(result).text)
	assert.match(text, /pw@firma\.example/)
	assert.match(text, /Peter Werner/)
	assert.match(text, /Direktør/)
	assert.match(text, /24 27 59 69/)
	for (const mail of ['ab', 'ks', 'info', 'salg', 'support']) {
		assert.ok(text.includes(`${mail}@firma.example`), mail)
	}
	assert.equal(asResult(result).reader, 'plain')
})

test('the contact list is added after the character cap, so a short cap cannot cut it', async () => {
	const r = rig({ 'https://firma.example/kontakt-os/': html(CONTACT_PAGE) })
	const { result } = await r.web.read({ url: 'https://firma.example/kontakt-os/', max_chars: 20 })
	assert.match(String(asResult(result).text), /pw@firma\.example/)
})

test('a read that leaves out several links is retried once with the browser reader', async () => {
	const calls: string[] = []
	const rendered = `Kontakt os\n\nPeter Werner, Direktør, 24 27 59 69, [pw@firma.example](mailto:pw@firma.example)\n\n${[
		'jk',
		'ln',
		'mh',
		'od',
		'ab',
		'ks',
		'info',
		'salg',
		'support',
	]
		.map((m) => `[${m}@firma.example](mailto:${m}@firma.example)`)
		.join(
			' ',
		)}\n\n${['70200001', '70200002', '70200003', '70200004', '70200005'].map((n) => `[${n}](tel:${n})`).join(' ')}`
	const r = rig(
		{ 'https://firma.example/kontakt-os/': html(CONTACT_PAGE) },
		{
			env: { CRAWL4AI_URL: 'http://crawl4ai:11235' },
			http: (async (url: string) => {
				calls.push(String(url))
				return Response.json({
					results: [
						{
							success: true,
							url: 'https://firma.example/kontakt-os/',
							html: CONTACT_PAGE,
							markdown: { raw_markdown: rendered },
						},
					],
				})
			}) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.read({ url: 'https://firma.example/kontakt-os/' })
	assert.deepEqual(calls, ['http://crawl4ai:11235/crawl'])
	assert.equal(asResult(result).reader, 'browser')
	assert.equal(outcome.reader, 'browser')
	assert.match(String(asResult(result).text), /Peter Werner, Direktør, 24 27 59 69/)
})

test('without a browser reader the plain read still lists the links and makes no browser call', async () => {
	const r = rig({ 'https://firma.example/kontakt-os/': html(CONTACT_PAGE) })
	await r.web.read({ url: 'https://firma.example/kontakt-os/' })
	assert.deepEqual(r.httpCalls, [])
})
