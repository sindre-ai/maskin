import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useCanWrite } from '@/hooks/use-can-write'
import type { CustomMcpServerSpec } from '@/lib/api'
import i18n from '@/lib/i18n'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/** The servers in a pasted .mcp.json, or an error message to show. */
export function parseMcpJson(
	json: string,
): { servers: Record<string, CustomMcpServerSpec> } | { error: string } {
	try {
		const parsed = JSON.parse(json)
		const servers = parsed?.mcpServers
		if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
			return { error: i18n.t('area:integrations.import.expectedFormat') }
		}
		return { servers: servers as Record<string, CustomMcpServerSpec> }
	} catch {
		return { error: i18n.t('area:integrations.import.invalidJson') }
	}
}

export function ImportMcpDialog({
	open,
	saving = false,
	error,
	onClose,
	onImport,
}: {
	open: boolean
	saving?: boolean
	/** A failure from adding the servers, shown under the paste box. */
	error?: string | null
	onClose: () => void
	onImport: (servers: Record<string, CustomMcpServerSpec>) => void
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const [json, setJson] = useState('')
	const [parseError, setParseError] = useState<string | null>(null)

	const close = () => {
		setJson('')
		setParseError(null)
		onClose()
	}

	const handleImport = () => {
		if (!canWrite) return
		const result = parseMcpJson(json)
		if ('error' in result) {
			setParseError(result.error)
			return
		}
		setParseError(null)
		onImport(result.servers)
	}

	const shown = parseError ?? error

	return (
		<Dialog open={open} onOpenChange={(v) => !v && close()}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t('integrations.import.title')}</DialogTitle>
					<DialogDescription>{t('integrations.import.description')}</DialogDescription>
				</DialogHeader>
				<Textarea
					value={json}
					onChange={(e) => setJson(e.target.value)}
					placeholder={
						'{\n  "mcpServers": {\n    "server-name": {\n      "command": "npx",\n      "args": ["-y", "package-name"],\n      "env": {}\n    }\n  }\n}'
					}
					className="min-h-[200px] font-mono text-sm"
				/>
				{shown && <p className="text-xs text-error">{shown}</p>}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" className={PILL_BUTTON} onClick={close} disabled={saving}>
						{t('shared:action.cancel')}
					</Button>
					<Button
						className={PILL_BUTTON}
						onClick={handleImport}
						disabled={!json.trim() || saving || !canWrite}
					>
						{t('integrations.import.action')}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	)
}
