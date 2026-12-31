import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { useAvailableObjectTypes } from '@/hooks/use-available-object-types'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MarkdownContent } from '../shared/markdown-content'
import { LinkedObjects } from './linked-objects'
import { MetadataProperties } from './metadata-properties'

interface ObjectCreateFormProps {
	objectId: string
	object?: import('@/lib/api').ObjectResponse
	onAutoCreate: (data: { type: string; title: string }) => void
	onUpdate?: (data: { title?: string; content?: string; status?: string }) => void
	isPending?: boolean
	error?: Error | null
}

export function ObjectCreateForm({
	objectId,
	object,
	onAutoCreate,
	onUpdate,
	isPending = false,
	error,
}: ObjectCreateFormProps) {
	const { t } = useTranslation('objects')
	const availableTypes = useAvailableObjectTypes()

	const [type, setType] = useState('')
	const [title, setTitle] = useState('')
	const hasAutoCreatedRef = useRef(false)
	const isValid = title.trim().length > 0 && type !== ''

	// Auto-create when form first becomes valid
	useEffect(() => {
		if (availableTypes.length === 0) return
		if (!isValid || hasAutoCreatedRef.current) return
		hasAutoCreatedRef.current = true
		onAutoCreate({ type, title: title.trim() })
	}, [isValid, type, title, onAutoCreate, availableTypes.length])

	if (availableTypes.length === 0) {
		return (
			<div className="max-w-3xl mx-auto">
				<EmptyState title={t('list.create.noTypes')} description={t('list.create.noTypesHint')} />
			</div>
		)
	}

	// Once created, sync title updates on blur
	const handleTitleBlur = () => {
		if (object && title.trim() !== object.title && onUpdate) {
			onUpdate({ title: title.trim() })
		}
	}

	// Enter and Esc both leave the field. The typed title stays and is saved on blur.
	const handleTitleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		// Keys that belong to an input method (IME) are not ours.
		if (e.nativeEvent.isComposing) return
		if (e.key === 'Escape') e.stopPropagation()
		if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
	}

	const handleContentChange = (content: string) => {
		if (object && onUpdate) {
			onUpdate({ content })
		}
	}

	return (
		<div className="max-w-3xl mx-auto">
			{/* Title */}
			<textarea
				value={title}
				onChange={(e) => {
					setTitle(e.target.value)
					e.target.style.height = 'auto'
					e.target.style.height = `${e.target.scrollHeight}px`
				}}
				onBlur={handleTitleBlur}
				onKeyDown={handleTitleKeyDown}
				placeholder={t('list.create.untitled')}
				// biome-ignore lint/a11y/noAutofocus: focus title on create
				autoFocus
				rows={1}
				className="w-full text-2xl font-bold tracking-tight bg-transparent border-none outline-none text-foreground mb-2 resize-none overflow-hidden p-0 focus:outline-none"
				ref={(el) => {
					if (el) {
						el.style.height = 'auto'
						el.style.height = `${el.scrollHeight}px`
					}
				}}
			/>

			{/* Type selector */}
			<div className="mb-6">
				<ButtonGroup>
					{availableTypes.map((option) => (
						<Button
							key={option.value}
							type="button"
							variant={type === option.value ? 'secondary' : 'ghost'}
							size="sm"
							onClick={() => setType(option.value)}
							disabled={hasAutoCreatedRef.current}
						>
							{option.label}
						</Button>
					))}
				</ButtonGroup>
			</div>

			{/* Properties */}
			<div className="mb-6 w-fit">
				{object ? (
					<MetadataProperties object={object} />
				) : (
					<Button variant="ghost" size="sm" disabled>
						{t('list.create.addProperty')}
					</Button>
				)}
			</div>

			{/* Content editor */}
			<div className="mb-8">
				<MarkdownContent
					content={object?.content ?? ''}
					onChange={handleContentChange}
					editable
					surface="description"
					objectId={objectId}
				/>
			</div>

			{/* Linked objects */}
			<div className="border-t border-border pt-6 mb-8">
				<LinkedObjects
					objectId={objectId}
					objectType={object?.type ?? type}
					asSource={[]}
					asTarget={[]}
				/>
			</div>

			{isPending && <p className="text-xs text-muted-foreground">{t('list.create.creating')}</p>}

			{error && (
				<div className="rounded bg-error/10 px-3 py-2 text-sm text-error">
					{error.message || t('list.create.failed')}
				</div>
			)}
		</div>
	)
}
