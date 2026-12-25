import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Textarea } from '@/components/ui/textarea'
import { capture } from '@/lib/posthog'
import type { MarkdownParseErrorInfo } from '@maskin/markdown/react/editor'
import { Suspense, lazy, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

// Dynamic-imported so Tiptap never bundles into a read-only route (pulse
// notifications render through this file). The Vite chunk-name CI assertion
// enforces the split.
const MarkdownEditor = lazy(() =>
	import('@maskin/markdown/react/editor').then((m) => ({ default: m.MarkdownEditor })),
)

interface InputOption {
	label: string
	value: string
	description?: string
}

interface NotificationInputProps {
	metadata: Record<string, unknown>
	onSubmit: (response: unknown) => void
}

/**
 * Normalize metadata.options into an array of {label, value, description?}.
 * Tolerates three historically-seen shapes:
 *   1. Native array of objects (the canonical shape)
 *   2. JSON-stringified array (agents sometimes stringify)
 *   3. Pipe-delimited string like "Yes | No" (labels only)
 * Returns undefined if no usable options can be parsed.
 */
function coerceOptions(raw: unknown): InputOption[] | undefined {
	if (Array.isArray(raw)) {
		const valid = raw.filter(
			(o): o is InputOption =>
				!!o && typeof o === 'object' && typeof o.label === 'string' && typeof o.value === 'string',
		)
		return valid.length > 0 ? valid : undefined
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim()
		if (trimmed.startsWith('[')) {
			try {
				const parsed = JSON.parse(trimmed)
				return coerceOptions(parsed)
			} catch {
				// fall through to pipe-delimited handling
			}
		}
		if (trimmed.includes('|')) {
			const labels = trimmed
				.split('|')
				.map((s) => s.trim())
				.filter(Boolean)
			if (labels.length === 0) return undefined
			return labels.map((label) => ({
				label,
				value: label
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '_')
					.replace(/^_|_$/g, ''),
			}))
		}
	}
	return undefined
}

export function NotificationInput({ metadata, onSubmit }: NotificationInputProps) {
	const { t } = useTranslation('leftovers')
	const inputType = metadata.input_type as string
	const question = metadata.question as string | undefined
	const options = coerceOptions(metadata.options)
	const placeholder = metadata.placeholder as string | undefined
	const responsePlaceholder = placeholder ?? t('home.pulse.input.placeholder')
	const handleParseError = useCallback((info: MarkdownParseErrorInfo) => {
		capture('editor_markdown_parse_error', {
			error_class: info.errorClass,
			variant: info.variant,
			surface: info.surface,
			object_id: info.objectId,
		})
	}, [])

	const [singleValue, setSingleValue] = useState('')
	const [multiValues, setMultiValues] = useState<Set<string>>(new Set())
	const [textValue, setTextValue] = useState('')

	const toggleMulti = (value: string) => {
		setMultiValues((prev) => {
			const next = new Set(prev)
			if (next.has(value)) next.delete(value)
			else next.add(value)
			return next
		})
	}

	return (
		<Card className="mt-3">
			<CardContent className="pt-4 pb-4">
				<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">
					{inputType === 'confirmation'
						? t('home.pulse.input.confirmation')
						: t('home.pulse.input.decisionPoint')}
				</p>
				{question && <p className="text-sm font-medium mb-3">{question}</p>}

				{/* Single choice — radio buttons */}
				{inputType === 'single_choice' && Array.isArray(options) && (
					<>
						<RadioGroup
							value={singleValue}
							onValueChange={setSingleValue}
							className="space-y-2 mb-3"
						>
							{options.map((opt) => (
								<div
									key={opt.value}
									className="flex items-start gap-3 rounded-md border p-3 cursor-pointer hover:bg-accent hover:text-accent-foreground"
									onClick={() => setSingleValue(opt.value)}
									onKeyDown={(e) => e.key === 'Enter' && setSingleValue(opt.value)}
								>
									<RadioGroupItem value={opt.value} id={`sc-${opt.value}`} className="mt-0.5" />
									<Label htmlFor={`sc-${opt.value}`} className="cursor-pointer flex-1">
										<span className="text-sm font-medium">{opt.label}</span>
										{opt.description && (
											<span className="block text-xs text-muted-foreground">{opt.description}</span>
										)}
									</Label>
								</div>
							))}
						</RadioGroup>
						<Button size="sm" disabled={!singleValue} onClick={() => onSubmit(singleValue)}>
							{t('home.pulse.input.confirm')}
						</Button>
					</>
				)}

				{/* Multiple choice — checkboxes */}
				{inputType === 'multiple_choice' && Array.isArray(options) && (
					<>
						<div className="space-y-2 mb-3">
							{options.map((opt) => (
								<div
									key={opt.value}
									className="flex items-start gap-3 rounded-md border p-3 cursor-pointer hover:bg-accent hover:text-accent-foreground"
									onClick={() => toggleMulti(opt.value)}
									onKeyDown={(e) => e.key === 'Enter' && toggleMulti(opt.value)}
								>
									<Checkbox
										id={`mc-${opt.value}`}
										checked={multiValues.has(opt.value)}
										onCheckedChange={() => toggleMulti(opt.value)}
										className="mt-0.5"
									/>
									<Label htmlFor={`mc-${opt.value}`} className="cursor-pointer flex-1">
										<span className="text-sm font-medium">{opt.label}</span>
										{opt.description && (
											<span className="block text-xs text-muted-foreground">{opt.description}</span>
										)}
									</Label>
								</div>
							))}
						</div>
						<Button
							size="sm"
							disabled={multiValues.size === 0}
							onClick={() => onSubmit([...multiValues])}
						>
							{t('home.pulse.input.confirm')}
						</Button>
					</>
				)}

				{/* Text input */}
				{inputType === 'text' && (
					<>
						{(metadata.multiline as boolean) ? (
							<div className="mb-3 rounded-md border bg-background px-3 py-2 text-sm">
								<Suspense
									fallback={
										<Textarea
											value={textValue}
											onChange={(e) => setTextValue(e.target.value)}
											placeholder={responsePlaceholder}
											rows={3}
										/>
									}
								>
									{/* Submit is a button, not a blur, so the text is kept in step on every
									    edit through onChangeInternal; onChange covers the blur emit. */}
									<MarkdownEditor
										value={textValue}
										variant="notification"
										surface="notification"
										placeholder={responsePlaceholder}
										onChange={setTextValue}
										onChangeInternal={setTextValue}
										onParseError={handleParseError}
										className="[&>[contenteditable]]:min-h-[4.5rem] [&>[contenteditable]]:outline-none"
									/>
								</Suspense>
							</div>
						) : (
							<Input
								value={textValue}
								onChange={(e) => setTextValue(e.target.value)}
								placeholder={responsePlaceholder}
								className="mb-3"
							/>
						)}
						<Button size="sm" disabled={!textValue.trim()} onClick={() => onSubmit(textValue)}>
							{t('home.pulse.input.submit')}
						</Button>
					</>
				)}

				{/* Confirmation — yes/no */}
				{inputType === 'confirmation' && (
					<div className="flex gap-2">
						<Button size="sm" onClick={() => onSubmit(true)}>
							{t('home.pulse.input.yes')}
						</Button>
						<Button size="sm" variant="outline" onClick={() => onSubmit(false)}>
							{t('home.pulse.input.no')}
						</Button>
					</div>
				)}
			</CardContent>
		</Card>
	)
}
