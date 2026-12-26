/**
 * A fetch log for the Digital Post poller: one JSON line per letter handled, saved as a workspace
 * file so an agent can read it with the normal file tools. The Digital Post bet is judged by
 * comparing what Digital Post holds with what was saved, and this is the record of that.
 *
 * It wraps the poller's client and sink, so the poller itself is not changed and its order
 * (save first, receipt after) is untouched. A log that cannot be written is logged to the app log
 * and never holds back a letter.
 *
 * Proven against the mock only, not against Digital Post.
 *
 * Lines (JSON, one per line, times are ISO UTC):
 * - first_seen: a letter id was listed for the first time. Kept so "day 5" survives a restart.
 * - letter: a letter was receipted (outcome "receipted") or a step failed (outcome "failed").
 *   Carries fetched_at, saved_at, readable, receipt_at. "flag" is set on the worst case: the
 *   receipt went out without a saved readable file.
 * - flag: a letter is still in Digital Post after day 5 of the 7 day return window.
 * Logs carry letter ids only: no subject, sender or text.
 */
import { PDFDocument } from '@cantoo/pdf-lib'
import { logger } from '../logger'
import type { MemoClient, MemoList } from './client'
import type { Letter, LetterFile } from './memo'
import type { LetterSink } from './poller'

/** Digital Post sends a letter back to Virk after 7 days. Flag when 5 have passed. */
export const FLAG_AFTER_MS = 5 * 24 * 60 * 60 * 1000

export const FLAG_RECEIPT_WITHOUT_FILE = 'receipt_without_readable_file'
export const FLAG_UNFETCHED_PAST_DAY_5 = 'unfetched_past_day_5'

/**
 * "text": a text or HTML file with words in it. "pdf_opens": a PDF that opens with at least one
 * page; whether it has text or is a scan is NOT checked. "none": nothing an agent can read.
 */
export type Readable = 'text' | 'pdf_opens' | 'none'

export type FetchLogLine =
	| { kind: 'first_seen'; id: string; at: string }
	| {
			kind: 'letter'
			id: string
			outcome: 'receipted' | 'failed'
			fetched_at: string | null
			saved_at: string | null
			readable: Readable | null
			receipt_at: string | null
			flag: string | null
			stage?: string
			error?: string
			note?: string
	  }
	| { kind: 'flag'; id: string; flag: string; at: string; first_seen: string }

/** Where the lines go. Appending must be atomic per call. */
export interface FetchLogStore {
	append(lines: string[]): Promise<void>
	/** The whole log as text, '' when there is none yet. */
	read(): Promise<string>
}

const TEXTISH = /^(text\/|application\/(xml|json|xhtml))|\+xml$/i

function textOf(file: LetterFile): string {
	const raw = file.bytes.toString('utf8')
	if (!/html|xml/i.test(file.mime)) return raw
	return raw
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/&[a-z#0-9]+;/gi, ' ')
}

async function pdfOpens(file: LetterFile): Promise<boolean> {
	try {
		const doc = await PDFDocument.load(file.bytes)
		return doc.getPageCount() > 0
	} catch {
		return false
	}
}

export async function readableState(files: LetterFile[]): Promise<Readable> {
	if (files.some((f) => TEXTISH.test(f.mime) && textOf(f).trim().length > 0)) return 'text'
	for (const f of files) {
		if (
			(/pdf/i.test(f.mime) || f.bytes.subarray(0, 5).toString('latin1') === '%PDF-') &&
			(await pdfOpens(f))
		) {
			return 'pdf_opens'
		}
	}
	return 'none'
}

interface Track {
	fetchedAt?: string
	savedAt?: string
	readable?: Readable
}

export interface FetchLogOptions {
	store: FetchLogStore
	now?: () => Date
	flagAfterMs?: number
}

export interface FetchLog {
	wrapClient(inner: MemoClient): MemoClient
	wrapSink(inner: LetterSink): LetterSink
}

const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}...` : s)

export function createFetchLog(opts: FetchLogOptions): FetchLog {
	const { store } = opts
	const now = opts.now ?? (() => new Date())
	const flagAfterMs = opts.flagAfterMs ?? FLAG_AFTER_MS
	const iso = () => now().toISOString()

	const tracks = new Map<string, Track>()
	const firstSeen = new Map<string, string>()
	const flagged = new Set<string>()
	/** Last failure written per letter, so retries do not write the same line again. */
	const lastFailure = new Map<string, string>()
	let loaded: Promise<void> | null = null

	/** Reads what an earlier run wrote, so first-seen times and flags survive a restart. */
	function load(): Promise<void> {
		loaded ??= (async () => {
			try {
				for (const raw of (await store.read()).split('\n')) {
					if (!raw.trim()) continue
					try {
						const line = JSON.parse(raw) as FetchLogLine
						if (line.kind === 'first_seen' && !firstSeen.has(line.id))
							firstSeen.set(line.id, line.at)
						if (line.kind === 'flag' && line.flag === FLAG_UNFETCHED_PAST_DAY_5)
							flagged.add(line.id)
					} catch {
						// A damaged line is skipped; the rest still counts.
					}
				}
			} catch (err) {
				logger.error('Digital Post fetch log: could not read the log', { error: String(err) })
			}
		})()
		return loaded
	}

	async function write(lines: FetchLogLine[]): Promise<void> {
		if (lines.length === 0) return
		try {
			await store.append(lines.map((l) => JSON.stringify(l)))
		} catch (err) {
			// The log is a record, not a gate: a failed write never holds back a letter.
			logger.error('Digital Post fetch log: could not write the log', {
				lines: lines.length,
				error: String(err),
			})
		}
	}

	const track = (id: string): Track => {
		let t = tracks.get(id)
		if (!t) {
			t = {}
			tracks.set(id, t)
		}
		return t
	}

	async function failed(id: string, stage: string, err: unknown): Promise<void> {
		const message = clip(err instanceof Error ? err.message : String(err))
		const key = `${stage}:${message}`
		if (lastFailure.get(id) === key) return
		lastFailure.set(id, key)
		const t = tracks.get(id) ?? {}
		await write([
			{
				kind: 'letter',
				id,
				outcome: 'failed',
				fetched_at: t.fetchedAt ?? null,
				saved_at: t.savedAt ?? null,
				readable: t.readable ?? null,
				receipt_at: null,
				flag: null,
				stage,
				error: message,
			},
		])
	}

	async function afterList(list: MemoList): Promise<void> {
		await load()
		const at = now()
		const out: FetchLogLine[] = []
		for (const id of list.ids) {
			let seen = firstSeen.get(id)
			if (!seen) {
				seen = at.toISOString()
				firstSeen.set(id, seen)
				out.push({ kind: 'first_seen', id, at: seen })
			}
			if (!flagged.has(id) && at.getTime() - new Date(seen).getTime() > flagAfterMs) {
				flagged.add(id)
				out.push({
					kind: 'flag',
					id,
					flag: FLAG_UNFETCHED_PAST_DAY_5,
					at: at.toISOString(),
					first_seen: seen,
				})
			}
		}
		await write(out)
	}

	return {
		wrapClient(inner) {
			return {
				async listMemos() {
					const list = await inner.listMemos()
					await afterList(list)
					return list
				},
				async fetchMemo(id) {
					try {
						const xml = await inner.fetchMemo(id)
						track(id).fetchedAt = iso()
						return xml
					} catch (err) {
						await failed(id, 'fetch', err)
						throw err
					}
				},
				async sendReceipt(id) {
					const gone = (err: unknown) =>
						[404, 410].includes((err as { status?: number })?.status ?? 0)
					let note: string | undefined
					try {
						await inner.sendReceipt(id)
					} catch (err) {
						// The poller treats 404 and 410 as already received, so the log does too.
						if (!gone(err)) {
							await failed(id, 'receipt', err)
							throw err
						}
						note = 'receipt answered 404 or 410, treated as already received'
						await finish(id, note)
						throw err
					}
					await finish(id, note)
				},
			}
		},
		wrapSink(inner) {
			return {
				async save(letter: Letter) {
					try {
						await inner.save(letter)
					} catch (err) {
						await failed(letter.id, 'save', err)
						throw err
					}
					const t = track(letter.id)
					t.savedAt = iso()
					t.readable = await readableState(letter.files)
				},
			}
		},
	}

	async function finish(id: string, note?: string): Promise<void> {
		const t = tracks.get(id) ?? {}
		const worst = !t.savedAt || !t.readable || t.readable === 'none'
		await write([
			{
				kind: 'letter',
				id,
				outcome: 'receipted',
				fetched_at: t.fetchedAt ?? null,
				saved_at: t.savedAt ?? null,
				readable: t.readable ?? null,
				receipt_at: iso(),
				flag: worst ? FLAG_RECEIPT_WITHOUT_FILE : null,
				...(note ? { note } : {}),
			},
		])
		tracks.delete(id)
		lastFailure.delete(id)
	}
}
