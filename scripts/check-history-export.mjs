#!/usr/bin/env node
// Checks a Maskin history export offline. No dependencies, no network: only Node 18 or newer.
//
//   node check-history-export.mjs <file.jsonl> [--expected-last-seal <hash>]
//
// Prints "valid" with the row count and the last seal, or "invalid" with the first problem, and
// exits 0 or 1. Keep the last seal of each check: pass it next time as --expected-last-seal, and
// the check also proves the history up to that seal was not changed in between.
//
// What it proves: every row still hashes to the h stored next to it, and every seal still matches
// the rows it covers and the seal before it. It cannot prove anything about history before the
// first seal it was given, or that nothing changed before your first export. See the spec's
// honest limit: someone with full database admin could drop the lock and recompute every seal.
//
// rowBody and sealHash below are copies of apps/dev/src/lib/history-seals.ts. A test runs both
// against each other, so change them together.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

function rowBody(row) {
	return JSON.stringify({
		id: row.id,
		workspace_id: row.workspace_id,
		actor_id: row.actor_id,
		action: row.action,
		entity_type: row.entity_type,
		entity_id: row.entity_id,
		data: row.data ?? null,
		created_at: row.created_at,
	})
}

function sealHash(prevSealHash, rowHashes) {
	const h = createHash('sha256')
	h.update(prevSealHash)
	for (const rh of rowHashes) h.update(`\n${rh}`)
	return h.digest('hex')
}

const args = process.argv.slice(2)
const expectedIndex = args.indexOf('--expected-last-seal')
const expectedLastSeal = expectedIndex >= 0 ? args[expectedIndex + 1] : undefined
const file = args.find(
	(_, i) => !args[i].startsWith('--') && (expectedIndex < 0 || i !== expectedIndex + 1),
)
if (!file) {
	console.error('usage: node check-history-export.mjs <file.jsonl> [--expected-last-seal <hash>]')
	process.exit(2)
}

function fail(message) {
	console.log(`invalid: ${message}`)
	process.exit(1)
}

let lineNo = 0
let rows = 0
let seals = 0
let sawHeader = false
let headerSealCount
let lastRowId = 0
let lastSeal = null
let startsMidChain = false
let pending = [] // { id, h } of rows since the last seal

const reader = createInterface({
	input: createReadStream(file, 'utf8'),
	crlfDelay: Number.POSITIVE_INFINITY,
})
for await (const line of reader) {
	lineNo++
	if (line.trim() === '') continue
	let item
	try {
		item = JSON.parse(line)
	} catch {
		fail(`line ${lineNo} is not valid JSON`)
	}
	if (item.t === 'header') {
		if (sawHeader) fail(`line ${lineNo}: a second header`)
		if (item.version !== 1) fail(`line ${lineNo}: unknown format version ${item.version}`)
		sawHeader = true
		headerSealCount = item.seal_count
	} else if (item.t === 'event') {
		if (!sawHeader) fail(`line ${lineNo}: a row before the header`)
		if (rowHashOf(item) !== item.h)
			fail(`row ${item.id} (line ${lineNo}) was changed: it does not match its hash`)
		if (item.id <= lastRowId) fail(`row ${item.id} (line ${lineNo}) is out of order or repeated`)
		lastRowId = item.id
		pending.push({ id: item.id, h: item.h })
		rows++
	} else if (item.t === 'seal') {
		const first = pending[0]?.id
		const last = pending[pending.length - 1]?.id
		const range = first === undefined ? 'no rows' : `rows ${first} to ${last}`
		if (lastSeal === null && item.prev_seal_hash !== '') startsMidChain = true
		if (lastSeal !== null && item.prev_seal_hash !== lastSeal) {
			fail(`the seal over ${range} does not follow the seal before it`)
		}
		if (pending.length !== item.row_count) {
			fail(
				`the seal over ${range} covers ${item.row_count} rows but the file has ${pending.length}: a row was removed or added`,
			)
		}
		if (first !== undefined && (first < item.from_event_id || last > item.to_event_id)) {
			fail(`the seal over ${range} says ${item.from_event_id} to ${item.to_event_id}`)
		}
		if (
			sealHash(
				item.prev_seal_hash,
				pending.map((r) => r.h),
			) !== item.seal_hash
		) {
			fail(`the seal over ${range} does not match its rows`)
		}
		lastSeal = item.seal_hash
		seals++
		pending = []
	} else {
		fail(`line ${lineNo}: unknown line type ${JSON.stringify(item.t)}`)
	}
}
if (!sawHeader) fail('no header: this is not a history export')
if (headerSealCount !== undefined && seals !== headerSealCount) {
	fail(`the header says ${headerSealCount} seals but the file has ${seals}: it was cut short`)
}
if (expectedLastSeal !== undefined && lastSeal !== expectedLastSeal) {
	fail(
		lastSeal === null
			? 'the file has no seal, so the expected last seal cannot be found'
			: `the last seal is ${lastSeal}, not the ${expectedLastSeal} you expected`,
	)
}

const midChain = startsMidChain ? ', the first seal follows one that is not in this file' : ''
const unsealed = pending.length > 0 ? `, ${pending.length} newest rows not sealed yet` : ''
console.log(
	`valid: ${rows} rows, ${seals} seals, last seal ${lastSeal ?? 'none'}${midChain}${unsealed}`,
)

function rowHashOf(row) {
	return sha256(rowBody(row))
}
