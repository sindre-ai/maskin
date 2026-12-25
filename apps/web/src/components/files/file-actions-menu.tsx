import { isHtml } from '@/components/files/file-body'
import { FileTagEditorPopover } from '@/components/files/file-tags'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useCanWrite } from '@/hooks/use-can-write'
import type { FileDetail } from '@/lib/api'
import { decodeBase64Utf8, downloadFile } from '@/lib/file-utils'
import {
	MOCKUP_VIEWPORT_PRESETS,
	type MockupViewportPreset,
	type ViewerVariantOverride,
	resolveViewerVariant,
} from '@/lib/viewer-detect'
import { Download, Link2, MessageSquare, MoreHorizontal, PanelRight, Tag } from 'lucide-react'
import { type Ref, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const VIEW_AS_AUTO = 'auto'

const VIEW_AS_OPTIONS: Array<{ value: string; labelKey: string; override: ViewerVariantOverride }> =
	[
		{ value: VIEW_AS_AUTO, labelKey: 'actions.viewAuto', override: null },
		{ value: 'deck', labelKey: 'actions.viewDeck', override: 'deck' },
		{ value: 'mockup', labelKey: 'actions.viewMockup', override: 'mockup' },
	]

const PRESET_LABEL_KEYS: Record<MockupViewportPreset, string> = {
	desktop: 'actions.presetDesktop',
	tablet: 'actions.presetTablet',
	phone: 'actions.presetPhone',
}

/**
 * The one button in the file page's top bar. Download, Comments, Properties, Edit tags and Linked
 * items and files live in its menu; an HTML file also gets its View as and Viewport sections. A
 * small dot on the button shows while the file has open comments, and the Comments item carries
 * the count. The count is only known for text-first markdown files, so for other files the item
 * reads "Comments" with no number and the button shows no dot.
 */
export function FileActionsMenu({
	file,
	buttonRef,
	commentCount,
	onToggleComments,
	onOpenProperties,
	onOpenLinked,
	variantOverride,
	mockupPreset,
	onVariantOverrideChange,
	onMockupPresetChange,
}: {
	file: FileDetail
	buttonRef: Ref<HTMLButtonElement>
	commentCount: number | null
	onToggleComments: () => void
	onOpenProperties: () => void
	onOpenLinked: () => void
	variantOverride: ViewerVariantOverride
	mockupPreset: MockupViewportPreset
	onVariantOverrideChange: (next: ViewerVariantOverride) => void
	onMockupPresetChange: (next: MockupViewportPreset) => void
}) {
	const { t } = useTranslation('files')
	const canWrite = useCanWrite()
	const [tagsOpen, setTagsOpen] = useState(false)
	// An item that opens something else (the drawer, the tag editor, the linked panel) takes focus
	// there; the menu must not hand it back to its button when it closes.
	const keepFocus = useRef(false)
	const html = isHtml(file.mimeType)

	const resolvedVariant = useMemo(() => {
		if (!html) return null
		const text = file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
		return resolveViewerVariant({ filename: file.name, html: text, override: variantOverride })
	}, [html, file.encoding, file.content, file.name, variantOverride])

	const viewAsValue =
		VIEW_AS_OPTIONS.find((option) => option.override === variantOverride)?.value ?? VIEW_AS_AUTO
	const hasOpenComments = commentCount !== null && commentCount > 0

	const opens = (action: () => void) => () => {
		keepFocus.current = true
		action()
	}

	return (
		<FileTagEditorPopover file={file} open={tagsOpen} onOpenChange={setTagsOpen}>
			<div className="relative inline-flex">
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger asChild>
						<Button
							ref={buttonRef}
							variant="ghost"
							size="icon"
							className="relative size-8 text-muted-foreground max-md:size-11"
							aria-label={t('actions.menu')}
							title={t('actions.menu')}
						>
							<MoreHorizontal size={14} />
							{hasOpenComments && (
								<span
									aria-hidden="true"
									className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-brand max-md:right-3 max-md:top-3"
								/>
							)}
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						className="min-w-56"
						onCloseAutoFocus={(event) => {
							if (!keepFocus.current) return
							keepFocus.current = false
							event.preventDefault()
						}}
					>
						<DropdownMenuItem onSelect={() => downloadFile(file)}>
							<Download size={14} className="text-muted-foreground" />
							{t('actions.download')}
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onToggleComments)}>
							<MessageSquare size={14} className="text-muted-foreground" />
							{commentCount === null
								? t('actions.comments')
								: t('actions.commentsCount', { count: commentCount })}
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onOpenProperties)}>
							<PanelRight size={14} className="text-muted-foreground" />
							{t('actions.properties')}
						</DropdownMenuItem>
						<DropdownMenuItem disabled={!canWrite} onSelect={opens(() => setTagsOpen(true))}>
							<Tag size={14} className="text-muted-foreground" />
							{t('actions.editTags')}
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onOpenLinked)}>
							<Link2 size={14} className="text-muted-foreground" />
							{t('actions.linked')}
						</DropdownMenuItem>
						{html && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuLabel>{t('actions.viewAs')}</DropdownMenuLabel>
								<DropdownMenuRadioGroup
									value={viewAsValue}
									onValueChange={(value) => {
										const match = VIEW_AS_OPTIONS.find((option) => option.value === value)
										onVariantOverrideChange(match ? match.override : null)
									}}
								>
									{VIEW_AS_OPTIONS.map((option) => (
										<DropdownMenuRadioItem key={option.value} value={option.value}>
											{t(option.labelKey)}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
								{resolvedVariant === 'mockup' && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuLabel>{t('actions.viewport')}</DropdownMenuLabel>
										<DropdownMenuRadioGroup
											value={mockupPreset}
											onValueChange={(value) => {
												if (value in MOCKUP_VIEWPORT_PRESETS) {
													onMockupPresetChange(value as MockupViewportPreset)
												}
											}}
										>
											{(Object.keys(MOCKUP_VIEWPORT_PRESETS) as MockupViewportPreset[]).map(
												(preset) => {
													const dims = MOCKUP_VIEWPORT_PRESETS[preset]
													return (
														<DropdownMenuRadioItem key={preset} value={preset}>
															<span>{t(PRESET_LABEL_KEYS[preset])}</span>
															<span className="ml-auto pl-4 font-mono text-xs text-muted-foreground tabular-nums">
																{dims.w}×{dims.h}
															</span>
														</DropdownMenuRadioItem>
													)
												},
											)}
										</DropdownMenuRadioGroup>
									</>
								)}
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</FileTagEditorPopover>
	)
}
