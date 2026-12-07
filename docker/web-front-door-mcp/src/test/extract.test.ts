import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractFields } from '../extract.js'
import { html, rig } from './helpers.js'

// Shaped like a real pricing page: plan names are plain divs, the price is a heading,
// the unit sits under it, and a badge ("Save 25 %") comes between name and price.
const PRICING = `<html><head><title>Pricing</title></head><body><main>
<h1>Start free, upgrade comfortably</h1>
<div>Monthly</div><div>Yearly</div>
<section>
  <div>Free</div><h5>$0</h5><div>per seat per month</div>
  <p>No-frills project management for startups.</p>
  <div>12 users</div>
</section>
<section>
  <div>Pro</div><div>Save</div><div>25</div><div>%</div><h5>$6</h5><div>per seat per month</div>
  <p>Credits are issued monthly per seat.</p>
  <div>1:5 Guests</div>
</section>
<section>
  <div>Business</div><div>Save</div><div>13</div><div>%</div><h5>$13</h5><div>per seat per month</div>
  <p>Credits are issued monthly per seat, with per-agent limits and usage reports.</p>
</section>
<section>
  <div>Enterprise Grid</div><h5>Quote on request</h5>
  <p>Custom credit allocations and priority support.</p>
</section>
</main></body></html>`

type Out = { fields: { field: string; status: string; candidates: { snippet: string }[] }[] }

async function extractFrom(page: string, fields: string[]) {
	const r = rig({ 'https://pricing.example/pricing': html(page) })
	const { result } = await r.web.extract({ url: 'https://pricing.example/pricing', fields })
	return Object.fromEntries((result as Out).fields.map((f) => [f.field, f]))
}

test('a pricing page gives plan names, price per plan and credits for phrase fields', async () => {
	const out = await extractFrom(PRICING, ['plan names', 'price per plan', 'AI credits'])
	const names = out['plan names']?.candidates.map((c) => c.snippet)
	assert.deepEqual(names, ['Free', 'Pro', 'Business', 'Enterprise Grid'])
	const prices = out['price per plan']?.candidates.map((c) => c.snippet) ?? []
	assert.ok(prices.includes('Free: $0 per seat per month'))
	assert.ok(prices.includes('Pro: $6 per seat per month'))
	assert.ok(prices.includes('Business: $13 per seat per month'))
	assert.ok(prices.includes('Enterprise Grid: Quote on request'))
	assert.equal(out['AI credits']?.status, 'found')
	assert.ok(out['AI credits']?.candidates.some((c) => /Credits are issued monthly/.test(c.snippet)))
})

test('a phrase that is nowhere on the page is still missing', async () => {
	const out = await extractFrom(PRICING, ['warranty period', 'plan colour'])
	assert.equal(out['warranty period']?.status, 'missing')
	assert.equal(out['plan colour']?.status, 'missing')
})

test('a field that already has candidates gets no extra ones from the phrase fallback', () => {
	const text = 'Weight: 2.5 kg\nColour: red'
	const input = { html: null, text, sourceUrl: 'https://x.example/', fetchedOn: '2026-12-03' }
	const [weight] = extractFields(input, ['weight'])
	assert.deepEqual(
		weight?.candidates.map((c) => c.snippet),
		['Weight: 2.5 kg'],
	)
})

test('the badge and calculator labels near a price are not taken as plan names', () => {
	const text = [
		'Pro',
		'Save',
		'25',
		'%',
		'##### $6',
		'per seat per month',
		'Price with us',
		'$720',
	].join('\n')
	const input = { html: null, text, sourceUrl: 'https://x.example/', fetchedOn: '2026-12-03' }
	const [names] = extractFields(input, ['plan names'])
	assert.deepEqual(
		names?.candidates.map((c) => c.snippet),
		['Pro'],
	)
})
