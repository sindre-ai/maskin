import { cn } from '@/lib/cn'
import type { ObjectPreview } from '@maskin/shared'
import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

// The row names the preview builds itself. The logic keys on the English words, so only what is
// drawn is translated; a label the server sent (a channel, an account) is drawn as it came.
const ROW_LABEL_KEY: Record<string, string> = {
	To: 'shared.previewMeta.to',
	Cc: 'shared.previewMeta.cc',
	From: 'shared.previewMeta.from',
	Subject: 'shared.previewMeta.subject',
}

interface ObjectPreviewMetaProps {
	preview: ObjectPreview
	/** Draws a detail row under another name (the draft card says To for a Slack channel). */
	relabel?: Record<string, string>
	/** Rows the card knows and the preview does not (who a Slack message is sent as). */
	extraRows?: ReadonlyArray<{ label: string; value: string }>
	/**
	 * The draft has nobody to go to and the card says so itself: the To row reads No recipient and
	 * the Missing line leaves out To and Channel, so it is not told twice.
	 */
	noRecipient?: boolean
}

/**
 * Who the text goes to, its subject, where it is published, and anything to fix before it can go: the part of
 * an object's preview that is not the text itself. The same block sits above the body in
 * chat, in For You and in the object page, so a draft reads the same wherever it is met.
 * Recipients show their name first and the address beside it, never one without the other
 * when both are known.
 */
export function ObjectPreviewMeta({
	preview,
	relabel,
	extraRows,
	noRecipient = false,
}: ObjectPreviewMetaProps) {
	const { t } = useTranslation('leftovers')
	const rowLabel = (label: string) => {
		const key = ROW_LABEL_KEY[label]
		return key ? t(key) : label
	}
	const to = preview.recipients.filter((r) => r.role === 'to')
	const cc = preview.recipients.filter((r) => r.role === 'cc')
	// `address` rows break only at an address's own separators, never mid-word.
	const rows: Array<{ label: string; value: string; address?: boolean }> = []
	if (to.length > 0)
		rows.push({ label: 'To', value: to.map(formatRecipient).join(', '), address: true })
	if (cc.length > 0)
		rows.push({ label: 'Cc', value: cc.map(formatRecipient).join(', '), address: true })
	// Who it is sent from reads before the subject, as in a mail client.
	const details = preview.details ?? []
	for (const detail of details) if (detail.label === 'From') rows.push(detail)
	if (preview.subject) rows.push({ label: 'Subject', value: preview.subject })
	// Where else it goes or when: the account a post is published as, a Slack channel.
	for (const detail of details) {
		if (detail.label !== 'From')
			rows.push({ ...detail, label: relabel?.[detail.label] ?? detail.label })
	}
	for (const row of extraRows ?? []) rows.push(row)
	if (noRecipient && !rows.some((row) => row.label === 'To')) {
		rows.unshift({ label: 'To', value: t('shared.previewMeta.noRecipient') })
	}
	const missing = noRecipient
		? preview.missing.filter((m) => !/^(to|channel)$/i.test(m))
		: preview.missing
	const problems = [
		...(missing.length > 0
			? [t('shared.previewMeta.missing', { fields: missing.join(', ') })]
			: []),
		...preview.warnings,
	]
	if (rows.length === 0 && problems.length === 0 && !preview.context) return null

	return (
		<div className="flex flex-col gap-1">
			{/* What the draft answers, so the text below is read in context. Not sent. */}
			{preview.context ? (
				<ReplyContext
					key={preview.context}
					text={preview.context}
					label={
						to[0]?.name
							? t('shared.previewMeta.wrote', { name: to[0].name })
							: t('shared.previewMeta.inReplyTo')
					}
				/>
			) : null}
			{rows.length > 0 ? (
				<dl className="flex flex-col gap-0.5 text-[12.5px]">
					{rows.map((row) => (
						<div key={row.label} className="flex gap-2">
							<dt className="w-20 shrink-0 text-muted-foreground">{rowLabel(row.label)}</dt>
							<dd className={cn('min-w-0 text-foreground', !row.address && 'break-words')}>
								{row.address ? breakableAddress(row.value) : row.value}
							</dd>
						</div>
					))}
				</dl>
			) : null}
			{problems.map((problem) => (
				<div key={problem} role="alert" className="text-[12.5px] text-warning">
					{problem}
				</div>
			))}
		</div>
	)
}

/**
 * The message a draft answers, clamped to five lines. A reply is approved after reading what it
 * answers, so a longer message opens in full with Show more; the toggle only appears when the
 * quote is actually cut off. The label names who wrote it (the draft goes back to them), or
 * says "In reply to" when no recipient is filed.
 */
function ReplyContext({ text, label }: { text: string; label: string }) {
	const { t } = useTranslation('leftovers')
	const quoteRef = useRef<HTMLQuoteElement>(null)
	const [expanded, setExpanded] = useState(false)
	const [clamped, setClamped] = useState(false)

	// Measured only while collapsed: once open, the toggle stays so it can be closed again.
	useLayoutEffect(() => {
		const quote = quoteRef.current
		if (quote && !expanded) setClamped(quote.scrollHeight > quote.clientHeight)
	}, [expanded])

	return (
		<figure className="mb-1">
			<figcaption className="text-[11px] text-muted-foreground">{label}</figcaption>
			<blockquote
				ref={quoteRef}
				className={`whitespace-pre-wrap border-l-2 border-border pl-2 text-[12.5px] text-muted-foreground ${expanded ? '' : 'line-clamp-5'}`}
			>
				{text}
			</blockquote>
			{clamped || expanded ? (
				<button
					type="button"
					aria-expanded={expanded}
					aria-label={
						expanded ? t('shared.previewMeta.showLessAria') : t('shared.previewMeta.showMoreAria')
					}
					onClick={() => setExpanded((open) => !open)}
					className="mt-0.5 text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
				>
					{expanded ? t('shared.previewMeta.showLess') : t('shared.previewMeta.showMore')}
				</button>
			) : null}
		</figure>
	)
}

function formatRecipient(r: ObjectPreview['recipients'][number]): string {
	if (r.name && r.address) return `${r.name} <${r.address}>`
	return r.name ?? r.address ?? ''
}

/**
 * An address may break only where an address can: after the @, a dot or a hyphen.
 * Without this a long address either overflows the row or, with `break-words`,
 * splits mid-word and reads as two.
 */
function breakableAddress(value: string) {
	const parts = value.split(/(?<=[@.-])/)
	let offset = 0
	return parts.map((part) => {
		const key = offset
		offset += part.length
		return (
			<Fragment key={key}>
				{part}
				{key + part.length < value.length ? <wbr /> : null}
			</Fragment>
		)
	})
}
