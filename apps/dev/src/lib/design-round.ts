import type { DesignMark, FileCommentAttachments } from '@maskin/shared'

// Round-send helpers for design mode: the per-page list in the round comment, and the counts
// the design_round_sent event carries. Pure, so the route stays readable and tests are cheap.

// Event payloads are capped, so the list is too. Past the cap the comment says how many were left
// out and points at the round link the comment already carries.
const MAX_LIST_CHARS = 5000

export interface RoundComment {
	body: string
	selector: string | null
	designMark: DesignMark | null
	attachments?: FileCommentAttachments | null
}

function clip(text: string, max: number): string {
	const one = text.replace(/\s+/g, ' ').trim()
	return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/**
 * What a reviewer attached to a comment: each file with its id, so the agent can open the
 * screenshot that belongs to this element, and each referenced item. Empty when nothing was.
 */
function attachmentLines(c: RoundComment): string[] {
	const files = c.attachments?.files ?? []
	const refs = c.attachments?.refs ?? []
	const lines: string[] = []
	if (files.length > 0) {
		lines.push(
			`  Files: ${files.map((f) => `${clip(f.name, 80)} (file id ${f.fileId})`).join(', ')}`,
		)
	}
	if (refs.length > 0) {
		lines.push(`  Items: ${refs.map((r) => `${clip(r.title, 80)} (${r.type} ${r.id})`).join(', ')}`)
	}
	return lines
}

function itemLine(c: RoundComment, mark: DesignMark): string {
	// Edit, remove and duplicate are already saved in the file by the time the round goes out, so
	// the line says what was done instead of repeating the generated comment body.
	if (mark.kind === 'edit') {
		const lines = [
			`- Text changed (already saved in the file): "${clip(mark.oldText ?? mark.elementText, 200)}" to "${clip(mark.newText ?? '', 400)}"`,
		]
		if (c.selector) lines.push(`  Element: ${clip(c.selector, 200)}`)
		return lines.join('\n')
	}
	if (mark.kind === 'remove' || mark.kind === 'duplicate') {
		const lines = [
			mark.kind === 'remove'
				? '- Removed (already saved in the file). Close the leftover gap, and do not recreate it in later rounds.'
				: '- Duplicated (already saved in the file): the copy sits right after the original.',
		]
		if (mark.elementText) lines.push(`  Text: "${clip(mark.elementText, 120)}"`)
		if (c.selector) lines.push(`  Element: ${clip(c.selector, 200)}`)
		return lines.join('\n')
	}
	const lines = [`- ${clip(c.body, 200)}`]
	if (mark.elementText) lines.push(`  Text: "${clip(mark.elementText, 120)}"`)
	if (c.selector) lines.push(`  Element: ${clip(c.selector, 200)}`)
	lines.push(...attachmentLines(c))
	return lines.join('\n')
}

/**
 * The part of the round comment that lists marked elements, grouped by page so the agent knows
 * which screen each one refers to. Empty string when no comment in the round was made in design
 * mode, so a plain round keeps its one-line comment as before.
 */
export function designRoundList(comments: RoundComment[]): string {
	const marked = comments.filter(
		(c): c is RoundComment & { designMark: DesignMark } => c.designMark !== null,
	)
	if (marked.length === 0) return ''
	const groups = new Map<string, { name: string; lines: string[] }>()
	for (const c of marked) {
		const key = c.designMark.pageId ?? ''
		const name = c.designMark.pageName || c.designMark.pageId || 'No page'
		const group = groups.get(key) ?? { name, lines: [] }
		group.lines.push(itemLine(c, c.designMark))
		groups.set(key, group)
	}
	const out: string[] = []
	let used = 0
	let left = marked.length
	for (const group of groups.values()) {
		const head = `Page: ${group.name}`
		if (used + head.length > MAX_LIST_CHARS) break
		out.push(head)
		used += head.length
		for (const line of group.lines) {
			if (used + line.length > MAX_LIST_CHARS) break
			out.push(line)
			used += line.length
			left -= 1
		}
	}
	if (left > 0) out.push(`…and ${left} more marked element${left === 1 ? '' : 's'} in the round.`)
	return out.join('\n')
}

/** Counts only: how many marked changes, how many of them comments, and a count per kind. */
export function designRoundCounts(comments: RoundComment[]): {
	changes: number
	comments: number
	kinds: Record<string, number>
} | null {
	const kinds: Record<string, number> = {}
	let changes = 0
	for (const c of comments) {
		if (!c.designMark) continue
		changes += 1
		kinds[c.designMark.kind] = (kinds[c.designMark.kind] ?? 0) + 1
	}
	if (changes === 0) return null
	return { changes, comments: kinds.comment ?? 0, kinds }
}
