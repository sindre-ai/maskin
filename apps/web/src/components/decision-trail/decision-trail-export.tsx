import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { useDecisionTrailFile, useDecisionTrailPreview } from '@/hooks/use-decision-trail'
import type { DecisionTrailPreview } from '@/lib/api'
import { useState } from 'react'
import { toast } from 'sonner'

type Format = 'markdown' | 'csv'

/** Hands the text to the browser as a file. */
function download(filename: string, mimeType: string, content: string) {
	const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
	const link = document.createElement('a')
	link.href = url
	link.download = filename
	document.body.appendChild(link)
	link.click()
	link.remove()
	URL.revokeObjectURL(url)
}

/**
 * Export the trail as markdown or CSV. A person picks the format and whether free text goes in,
 * sees the exact text of the file, and only then confirms. Nothing is made before that.
 */
export function DecisionTrailExport({
	workspaceId,
	disabled,
}: {
	workspaceId: string
	disabled?: boolean
}) {
	const [open, setOpen] = useState(false)
	const [format, setFormat] = useState<Format>('markdown')
	const [freeText, setFreeText] = useState(false)
	const [preview, setPreview] = useState<DecisionTrailPreview | null>(null)
	const previewCall = useDecisionTrailPreview(workspaceId)
	const fileCall = useDecisionTrailFile(workspaceId)

	function reset() {
		setPreview(null)
		previewCall.reset()
		fileCall.reset()
	}

	function close() {
		setOpen(false)
		reset()
	}

	function showPreview() {
		previewCall.mutate(
			{ format, include_free_text: freeText },
			{ onSuccess: (result) => setPreview(result) },
		)
	}

	function confirm() {
		if (!preview) return
		fileCall.mutate(
			{ format, include_free_text: freeText, confirm_hash: preview.confirm_hash },
			{
				onSuccess: (file) => {
					download(file.filename, file.mime_type, file.content)
					toast.success('Export made')
					close()
				},
			},
		)
	}

	return (
		<>
			<Button
				type="button"
				size="sm"
				variant="outline"
				disabled={disabled}
				onClick={() => setOpen(true)}
			>
				Export
			</Button>
			<Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
				<DialogContent className="max-w-2xl overflow-hidden">
					<DialogHeader>
						<DialogTitle>Export the decision record</DialogTitle>
						<DialogDescription>
							You see exactly what goes in the file before it is made. Linked items show as a type
							and an id, never a title. There is no public link.
						</DialogDescription>
					</DialogHeader>
					{preview ? (
						<div className="flex min-w-0 flex-col gap-2">
							<p className="text-xs text-muted-foreground">
								{preview.row_count} decisions
								{preview.cut ? ', cut at the newest ones' : ''}. This is the whole file.
							</p>
							<pre className="max-h-80 w-full min-w-0 overflow-auto rounded-md border border-border bg-muted p-3 text-xs">
								{preview.preview}
							</pre>
							{fileCall.isError && (
								<p role="alert" className="text-sm text-destructive">
									{fileCall.error?.message ?? 'The export failed.'} Preview again.
								</p>
							)}
						</div>
					) : (
						<div className="flex flex-col gap-4">
							<fieldset className="flex flex-col gap-2">
								<legend className="mb-1 text-sm font-medium">Format</legend>
								{(['markdown', 'csv'] as const).map((f) => (
									<Label key={f} className="flex items-center gap-2 font-normal">
										<input
											type="radio"
											name="decision-trail-format"
											checked={format === f}
											onChange={() => setFormat(f)}
										/>
										{f === 'markdown' ? 'Markdown' : 'CSV'}
									</Label>
								))}
							</fieldset>
							<Label className="flex items-start gap-2 font-normal">
								<Checkbox
									checked={freeText}
									onCheckedChange={(v) => setFreeText(v === true)}
									className="mt-0.5"
								/>
								<span>
									Include free text (what was decided, assumptions, reasons to reverse, allowed by).
									It can hold anything, so read the preview.
								</span>
							</Label>
							{previewCall.isError && (
								<p role="alert" className="text-sm text-destructive">
									{previewCall.error?.message ?? 'The preview failed.'}
								</p>
							)}
						</div>
					)}
					<DialogFooter>
						{preview ? (
							<>
								<Button type="button" variant="outline" onClick={reset}>
									Back
								</Button>
								<Button type="button" disabled={fileCall.isPending} onClick={confirm}>
									Make the file
								</Button>
							</>
						) : (
							<>
								<Button type="button" variant="outline" onClick={close}>
									Cancel
								</Button>
								<Button type="button" disabled={previewCall.isPending} onClick={showPreview}>
									Show preview
								</Button>
							</>
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	)
}
