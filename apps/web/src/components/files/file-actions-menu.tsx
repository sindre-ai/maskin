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
import { Download, Link2, MessageSquare, MoreHorizontal, PanelRight, Star, Tag } from 'lucide-react'
import { type Ref, useMemo, useRef, useState } from 'react'

const VIEW_AS_AUTO = 'auto'

const VIEW_AS_OPTIONS: Array<{ value: string; label: string; override: ViewerVariantOverride }> = [
	{ value: VIEW_AS_AUTO, label: 'Auto (detect)', override: null },
	{ value: 'deck', label: 'Deck', override: 'deck' },
	{ value: 'mockup', label: 'Mockup', override: 'mockup' },
]

const PRESET_LABELS: Record<MockupViewportPreset, string> = {
	desktop: 'Desktop',
	tablet: 'Tablet',
	phone: 'Phone',
}

/**
 * The one button in the file page's top bar. Download, Comments, Properties, Pin to sidebar,
 * Edit tags and Linked items and files live in its menu; an HTML file also gets its View as and
 * Viewport sections. A small dot on the button shows while the file has open comments, and the
 * Comments item carries the count. The count is only known for text-first markdown files, so for
 * other files the item reads "Comments" with no number and the button shows no dot.
 */
export function FileActionsMenu({
	file,
	buttonRef,
	commentCount,
	isPinned,
	onTogglePin,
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
	isPinned: boolean
	onTogglePin: (fileId: string) => void
	onToggleComments: () => void
	onOpenProperties: () => void
	onOpenLinked: () => void
	variantOverride: ViewerVariantOverride
	mockupPreset: MockupViewportPreset
	onVariantOverrideChange: (next: ViewerVariantOverride) => void
	onMockupPresetChange: (next: MockupViewportPreset) => void
}) {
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
							aria-label="File actions"
							title="File actions"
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
							Download
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onToggleComments)}>
							<MessageSquare size={14} className="text-muted-foreground" />
							{commentCount === null ? 'Comments' : `Comments ${commentCount}`}
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onOpenProperties)}>
							<PanelRight size={14} className="text-muted-foreground" />
							Properties
						</DropdownMenuItem>
						{html && (
							<DropdownMenuItem onSelect={() => onTogglePin(file.id)}>
								<Star
									size={14}
									className={isPinned ? 'fill-current text-foreground' : 'text-muted-foreground'}
								/>
								{isPinned ? 'Pinned to sidebar' : 'Pin to sidebar'}
							</DropdownMenuItem>
						)}
						<DropdownMenuItem disabled={!canWrite} onSelect={opens(() => setTagsOpen(true))}>
							<Tag size={14} className="text-muted-foreground" />
							Edit tags
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={opens(onOpenLinked)}>
							<Link2 size={14} className="text-muted-foreground" />
							Linked items and files
						</DropdownMenuItem>
						{html && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuLabel>View as</DropdownMenuLabel>
								<DropdownMenuRadioGroup
									value={viewAsValue}
									onValueChange={(value) => {
										const match = VIEW_AS_OPTIONS.find((option) => option.value === value)
										onVariantOverrideChange(match ? match.override : null)
									}}
								>
									{VIEW_AS_OPTIONS.map((option) => (
										<DropdownMenuRadioItem key={option.value} value={option.value}>
											{option.label}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
								{resolvedVariant === 'mockup' && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuLabel>Viewport</DropdownMenuLabel>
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
															<span>{PRESET_LABELS[preset]}</span>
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
