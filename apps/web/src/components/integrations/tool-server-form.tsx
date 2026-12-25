import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useCanWrite } from '@/hooks/use-can-write'
import { useIntegrations } from '@/hooks/use-integrations'
import type { CustomMcpServerSpec } from '@/lib/api'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useWorkspace } from '@/lib/workspace-context'
import { byoApiKeyEnvName, byoLoginEnvNames } from '@maskin/shared'
import { Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

type Pair = { id: number; key: string; value: string }

/** A saved Keychain credential a value can point at, instead of holding the secret itself. */
export interface CredentialOption {
	label: string
	/** The env var that stands for it, written into the value as ${NAME}. */
	envName: string
}

/** The workspace's saved API keys and logins, as things a value can refer to. */
export function useCredentialOptions(): CredentialOption[] {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()
	const { data } = useIntegrations(workspaceId)
	const options: CredentialOption[] = []
	for (const row of data ?? []) {
		if (!row.displayName || (row.status !== 'active' && row.status !== 'pending_undo')) continue
		if (row.providerMode === 'byo_apikey') {
			const envName = byoApiKeyEnvName(row.displayName)
			if (envName) options.push({ label: row.displayName, envName })
		} else if (row.providerMode === 'byo_login') {
			const names = byoLoginEnvNames(row.displayName)
			if (names) {
				options.push({
					label: t('tools.form.credential_username', { name: row.displayName }),
					envName: names.username,
				})
				options.push({
					label: t('tools.form.credential_password', { name: row.displayName }),
					envName: names.password,
				})
			}
		}
	}
	return options
}

/** The value with the credential's reference added on the end, so "Bearer " + a key works. */
export function withCredential(value: string, envName: string): string {
	return `${value}\${${envName}}`
}

function toPairs(record: Record<string, string> | undefined): Pair[] {
	return Object.entries(record ?? {}).map(([key, value], id) => ({ id, key, value }))
}

function fromPairs(pairs: Pair[]): Record<string, string> {
	const out: Record<string, string> = {}
	for (const pair of pairs) {
		if (pair.key.trim()) out[pair.key.trim()] = pair.value
	}
	return out
}

/**
 * Add or edit one custom MCP server: a name and either a command to run (stdio) or a URL to
 * call (http). Env and header values arrive masked when editing; leave a mask as it is to
 * keep the stored value.
 */
export function ToolServerForm({
	initialName = '',
	initialServer,
	saving = false,
	error,
	onSave,
	onCancel,
}: {
	initialName?: string
	initialServer?: CustomMcpServerSpec
	saving?: boolean
	error?: string | null
	onSave: (name: string, server: CustomMcpServerSpec) => void
	onCancel: () => void
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const [name, setName] = useState(initialName)
	const [transport, setTransport] = useState<'stdio' | 'http'>(
		initialServer?.url ? 'http' : 'stdio',
	)

	const [command, setCommand] = useState(initialServer?.command ?? '')
	const [args, setArgs] = useState(initialServer?.args?.join(', ') ?? '')
	const [envPairs, setEnvPairs] = useState<Pair[]>(toPairs(initialServer?.env))

	const [url, setUrl] = useState(initialServer?.url ?? '')
	const [headerPairs, setHeaderPairs] = useState<Pair[]>(toPairs(initialServer?.headers))

	const canSave =
		canWrite && !!name.trim() && (transport === 'stdio' ? !!command.trim() : !!url.trim())

	const handleSave = () => {
		if (!canSave) return
		if (transport === 'stdio') {
			onSave(name.trim(), {
				type: 'stdio',
				command: command.trim(),
				args: args
					.split(',')
					.map((a) => a.trim())
					.filter(Boolean),
				env: fromPairs(envPairs),
			})
		} else {
			onSave(name.trim(), { type: 'http', url: url.trim(), headers: fromPairs(headerPairs) })
		}
	}

	return (
		<form
			className="space-y-3 rounded-xl border border-border bg-card p-4"
			onSubmit={(e) => {
				e.preventDefault()
				handleSave()
			}}
			onKeyDown={(e) => {
				// Only a text field: an Esc meant for an open dropdown must not cancel the form.
				if (e.key === 'Escape' && e.target instanceof HTMLInputElement && !saving) onCancel()
			}}
		>
			<div className="flex flex-wrap gap-2">
				<div className="min-w-0 flex-1 basis-40">
					<Label htmlFor="tool-server-name">{t('tools.form.name')}</Label>
					<Input
						id="tool-server-name"
						autoFocus
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={t('tools.form.name_placeholder')}
					/>
				</div>
				<div className="w-full sm:w-32">
					<Label>{t('tools.form.transport')}</Label>
					<Select value={transport} onValueChange={(v) => setTransport(v as 'stdio' | 'http')}>
						<SelectTrigger aria-label={t('tools.form.transport')}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="stdio">stdio</SelectItem>
							<SelectItem value="http">HTTP</SelectItem>
						</SelectContent>
					</Select>
				</div>
			</div>

			{transport === 'stdio' ? (
				<>
					<div>
						<Label htmlFor="tool-server-command">{t('tools.form.command')}</Label>
						<Input
							id="tool-server-command"
							value={command}
							onChange={(e) => setCommand(e.target.value)}
							placeholder={t('tools.form.command_placeholder')}
						/>
					</div>
					<div>
						<Label htmlFor="tool-server-args">{t('tools.form.args')}</Label>
						<Input
							id="tool-server-args"
							value={args}
							onChange={(e) => setArgs(e.target.value)}
							placeholder={t('tools.form.args_placeholder')}
						/>
					</div>
					<PairEditor
						label={t('tools.form.env_label')}
						pairs={envPairs}
						onChange={setEnvPairs}
						keyPlaceholder="KEY"
						valuePlaceholder={t('tools.form.value_placeholder')}
					/>
				</>
			) : (
				<>
					<div>
						<Label htmlFor="tool-server-url">URL</Label>
						<Input
							id="tool-server-url"
							value={url}
							onChange={(e) => setUrl(e.target.value)}
							placeholder={t('tools.form.url_placeholder')}
						/>
					</div>
					<PairEditor
						label={t('tools.form.headers_label')}
						pairs={headerPairs}
						onChange={setHeaderPairs}
						keyPlaceholder="Header-Name"
						valuePlaceholder={t('tools.form.value_placeholder')}
					/>
				</>
			)}

			{error && <p className="text-xs text-error">{error}</p>}

			<div className="flex justify-end gap-2 pt-1">
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className={PILL_BUTTON}
					onClick={onCancel}
					disabled={saving}
				>
					{t('shared:action.cancel')}
				</Button>
				<ViewerTooltip>
					<Button type="submit" size="sm" className={PILL_BUTTON} disabled={!canSave || saving}>
						{t('shared:action.save')}
					</Button>
				</ViewerTooltip>
			</div>
		</form>
	)
}

function PairEditor({
	label,
	pairs,
	onChange,
	keyPlaceholder,
	valuePlaceholder,
}: {
	label: string
	pairs: Pair[]
	onChange: (pairs: Pair[]) => void
	keyPlaceholder: string
	valuePlaceholder: string
}) {
	const { t } = useTranslation('area')
	const credentials = useCredentialOptions()
	const nextId = pairs.reduce((max, p) => Math.max(max, p.id + 1), 0)
	const patch = (id: number, change: Partial<Pair>) =>
		onChange(pairs.map((p) => (p.id === id ? { ...p, ...change } : p)))
	return (
		<div>
			<div className="mb-1 flex items-center justify-between">
				<Label>{label}</Label>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					onClick={() => onChange([...pairs, { id: nextId, key: '', value: '' }])}
				>
					<Plus className="mr-1 h-3 w-3" />
					{t('shared:action.add')}
				</Button>
			</div>
			{pairs.map((pair) => (
				<div key={pair.id} className="mb-1 flex flex-wrap gap-2">
					<Input
						value={pair.key}
						onChange={(e) => patch(pair.id, { key: e.target.value })}
						placeholder={keyPlaceholder}
						aria-label={t('tools.form.pair_name_aria', { label })}
						className="min-w-0 flex-1 font-mono text-xs"
					/>
					<Input
						value={pair.value}
						onChange={(e) => patch(pair.id, { value: e.target.value })}
						placeholder={valuePlaceholder}
						aria-label={t('tools.form.pair_value_aria', { label })}
						className="min-w-0 flex-1 font-mono text-xs"
					/>
					{credentials.length > 0 && (
						// A saved credential instead of a pasted secret: the value keeps a reference, and
						// the Keychain stays the one place the key lives and is rotated.
						<Select
							value=""
							onValueChange={(envName) =>
								patch(pair.id, { value: withCredential(pair.value, envName) })
							}
						>
							<SelectTrigger
								aria-label={t('tools.form.credential_aria', {
									label: label.toLowerCase(),
									row: pair.key || t('tools.form.row'),
								})}
								className="w-full sm:w-44"
							>
								<SelectValue placeholder={t('tools.form.credential_placeholder')} />
							</SelectTrigger>
							<SelectContent>
								{credentials.map((c) => (
									<SelectItem key={c.envName} value={c.envName}>
										{c.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
					<Button
						type="button"
						size="icon"
						variant="ghost"
						className="shrink-0 text-muted-foreground hover:text-error"
						aria-label={t('tools.form.remove_row_aria', { label: label.toLowerCase() })}
						onClick={() => onChange(pairs.filter((p) => p.id !== pair.id))}
					>
						<Trash2 className="h-3 w-3" />
					</Button>
				</div>
			))}
		</div>
	)
}
