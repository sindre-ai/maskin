/**
 * The Digital Post poll loop: list memos, fetch each one, SAVE IT, and only then send the receipt.
 *
 * Order matters. A receipt deletes the letter from Digital Post, and a letter not received within
 * 7 days is sent back to Virk. So a letter is receipted only after the sink says it is stored,
 * and any failure before that leaves it in Digital Post for the next cycle.
 *
 * Proven against the local mock only. Not wired into app boot: whoever deploys it decides where it
 * runs and with which sink and reporter.
 */
import { isRetryableError } from './client'
import type { MemoClient } from './client'
import { type Letter, parseMemo } from './memo'
import { backoffMs, withRetry } from './retry'

export interface LetterSink {
	/**
	 * Resolves only when the letter is durably stored and readable. Must be safe to call twice for
	 * the same letter id (a crash between save and receipt makes the next cycle save it again).
	 */
	save(letter: Letter): Promise<void>
}

export type PollStage = 'fetch' | 'parse' | 'save' | 'receipt'

export type PollEvent =
	| { kind: 'list_ok'; listed: number; ids: string[] }
	| { kind: 'list_failed'; error: string; consecutive: number }
	| { kind: 'invalid_ids'; ids: string[] }
	| { kind: 'letter_failed'; id: string; stage: PollStage; error: string }
	| { kind: 'letter_done'; id: string; label: string; files: number }
	/** Last event of every cycle, so a reporter can judge the whole cycle at once. */
	| { kind: 'cycle_end' }

export interface PollReporter {
	report(event: PollEvent): void | Promise<void>
}

export interface PollerOptions {
	client: MemoClient
	sink: LetterSink
	reporter?: PollReporter
	/** Wait between cycles when all is well. Default 10 minutes. */
	intervalMs?: number
	/** Longest wait between cycles while listing keeps failing. Default 30 minutes. */
	maxBackoffMs?: number
	/** Tries per call inside a cycle, first one included. Default 3. */
	attempts?: number
	retryBaseMs?: number
	retryMaxMs?: number
	/** Memos handled per cycle, so one huge backlog cannot hold a cycle for hours. Default 200. */
	maxPerCycle?: number
	sleep?: (ms: number) => Promise<void>
	random?: () => number
}

export interface CycleResult {
	listed: number
	/** Letters saved and receipted this cycle. */
	done: string[]
	/** Letters that are saved but whose receipt did not go through. They stay in Digital Post. */
	savedNotReceipted: string[]
	failed: Array<{ id: string; stage: PollStage; error: string }>
	listFailed: boolean
}

class StageError extends Error {
	constructor(
		readonly stage: PollStage,
		readonly cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : String(cause))
	}
}

export const DEFAULT_INTERVAL_MS = 10 * 60 * 1000

export class DigitalPostPoller {
	private readonly o: Required<
		Pick<
			PollerOptions,
			'intervalMs' | 'maxBackoffMs' | 'attempts' | 'retryBaseMs' | 'retryMaxMs' | 'maxPerCycle'
		>
	> &
		PollerOptions
	/** Saved, receipt not yet confirmed. Next cycle skips the fetch and save and retries the receipt. */
	private readonly pendingReceipt = new Set<string>()
	private consecutiveListFailures = 0
	private timer: NodeJS.Timeout | null = null
	private stopped = true
	private stopRequested = false
	private inFlight: Promise<unknown> | null = null
	private wake: (() => void) | null = null

	constructor(options: PollerOptions) {
		this.o = {
			intervalMs: DEFAULT_INTERVAL_MS,
			maxBackoffMs: 30 * 60 * 1000,
			attempts: 3,
			retryBaseMs: 1_000,
			retryMaxMs: 15_000,
			maxPerCycle: 200,
			...options,
		}
	}

	private async emit(event: PollEvent): Promise<void> {
		try {
			await this.o.reporter?.report(event)
		} catch {
			// A broken reporter must never stop letters being received.
		}
	}

	private retry<T>(fn: () => Promise<T>, retryable: (err: unknown) => boolean): Promise<T> {
		return withRetry(fn, {
			attempts: this.o.attempts,
			baseMs: this.o.retryBaseMs,
			maxMs: this.o.retryMaxMs,
			sleep: this.o.sleep,
			random: this.o.random,
			isRetryable: retryable,
		})
	}

	/** One pass over what Digital Post has waiting. Never throws. */
	async runCycle(): Promise<CycleResult> {
		const result: CycleResult = {
			listed: 0,
			done: [],
			savedNotReceipted: [],
			failed: [],
			listFailed: false,
		}

		let ids: string[]
		try {
			const list = await this.retry(() => this.o.client.listMemos(), isRetryableError)
			ids = list.ids
			this.consecutiveListFailures = 0
			if (list.invalid.length > 0) await this.emit({ kind: 'invalid_ids', ids: list.invalid })
			await this.emit({ kind: 'list_ok', listed: ids.length, ids })
		} catch (err) {
			this.consecutiveListFailures++
			result.listFailed = true
			await this.emit({
				kind: 'list_failed',
				error: err instanceof Error ? err.message : String(err),
				consecutive: this.consecutiveListFailures,
			})
			await this.emit({ kind: 'cycle_end' })
			return result
		}

		result.listed = ids.length
		// A letter we already saved goes first: its receipt is the only thing left to do.
		ids.sort((a, b) => Number(this.pendingReceipt.has(b)) - Number(this.pendingReceipt.has(a)))
		for (const id of ids.slice(0, this.o.maxPerCycle)) {
			if (this.stopRequested) break
			await this.handleMemo(id, result)
		}
		await this.emit({ kind: 'cycle_end' })
		return result
	}

	private async handleMemo(id: string, result: CycleResult): Promise<void> {
		let letter: Letter | undefined
		try {
			if (!this.pendingReceipt.has(id)) {
				const xml = await this.stage('fetch', () =>
					this.retry(() => this.o.client.fetchMemo(id), isRetryableError),
				)
				letter = await this.stage('parse', async () => parseMemo(id, xml))
				const toSave = letter
				// The sink's errors are unknown to us, so every one gets the retries.
				await this.stage('save', () =>
					this.retry(
						() => this.o.sink.save(toSave),
						() => true,
					),
				)
				this.pendingReceipt.add(id)
			}
			try {
				await this.stage('receipt', () =>
					this.retry(() => this.o.client.sendReceipt(id), isRetryableError),
				)
			} catch (err) {
				// 404 or 410 on the receipt: Digital Post no longer has it, so it is already received.
				const cause = err instanceof StageError ? err.cause : err
				const gone = (cause as { status?: number })?.status
				if (gone !== 404 && gone !== 410) throw err
			}
			this.pendingReceipt.delete(id)
			result.done.push(id)
			await this.emit({
				kind: 'letter_done',
				id,
				label: letter?.label ?? '',
				files: letter?.files.length ?? 0,
			})
		} catch (err) {
			const stage: PollStage = err instanceof StageError ? err.stage : 'fetch'
			const message = err instanceof Error ? err.message : String(err)
			result.failed.push({ id, stage, error: message })
			if (this.pendingReceipt.has(id)) result.savedNotReceipted.push(id)
			await this.emit({ kind: 'letter_failed', id, stage, error: message })
		}
	}

	private async stage<T>(stage: PollStage, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn()
		} catch (err) {
			throw new StageError(stage, err)
		}
	}

	/** Starts the loop. A failing cycle never ends it. Calling start twice does nothing. */
	start(): void {
		if (!this.stopped) return
		this.stopped = false
		this.stopRequested = false
		const loop = async () => {
			while (!this.stopped) {
				this.inFlight = this.runCycle()
				const res = (await this.inFlight) as CycleResult
				this.inFlight = null
				if (this.stopped) break
				const wait = res.listFailed
					? backoffMs(
							this.consecutiveListFailures,
							this.o.intervalMs,
							this.o.maxBackoffMs,
							0.2,
							this.o.random,
						)
					: this.o.intervalMs
				await this.pause(wait)
			}
		}
		void loop()
	}

	private pause(ms: number): Promise<void> {
		return new Promise<void>((resolve) => {
			this.wake = resolve
			this.timer = setTimeout(() => {
				this.timer = null
				this.wake = null
				resolve()
			}, ms)
		})
	}

	/** Stops after the cycle in flight finishes. */
	async stop(): Promise<void> {
		this.stopped = true
		this.stopRequested = true
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = null
			this.wake?.()
			this.wake = null
		}
		await this.inFlight?.catch(() => undefined)
	}
}
