import { PropertyTypeGrid, propertyTypeLabel } from '@/components/objects/property-type-grid'
import type { PropertyType } from '@/components/objects/property-type-grid'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useCreateItemType } from '@/hooks/use-workspaces'
import { ApiError } from '@/lib/api'
import {
	ITEM_TYPE_DEFAULT_STATUSES,
	type ItemTypePlan,
	type ItemTypeProposal,
	type ItemTypeSettings,
	itemTypeProposalSchema,
	planItemType,
} from '@maskin/shared'
import { Plus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface PropertyRow {
	key: number
	name: string
	type: PropertyType
	options: string
}

const splitList = (value: string) =>
	value
		.split(',')
		.map((v) => v.trim())
		.filter(Boolean)

/** Reads a proposal an agent put in the page address (?proposal=<json>). Anything invalid is dropped. */
export function parseItemTypeProposal(raw: string | undefined): ItemTypeProposal | undefined {
	if (!raw) return undefined
	try {
		const parsed = itemTypeProposalSchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : undefined
	} catch {
		return undefined
	}
}

/**
 * Add an item type in two steps: fill in the name, statuses and properties, then see exactly what
 * will be created before anything is written. Opened from the Item types page, or prefilled from a
 * proposal an agent made in chat. The server re-checks everything, so a clash that appears between
 * the two steps is shown as the error it is.
 */
export function AddItemTypeDialog({
	open,
	onOpenChange,
	workspaceId,
	settings,
	takenTypeIds,
	initial,
	onCreated,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	settings: ItemTypeSettings
	takenTypeIds: string[]
	initial?: ItemTypeProposal
	onCreated: (typeId: string, displayName: string) => void
}) {
	const { t } = useTranslation('objects')
	const createType = useCreateItemType(workspaceId)
	const [step, setStep] = useState<'form' | 'confirm'>('form')
	const [name, setName] = useState('')
	const [statuses, setStatuses] = useState('')
	const [rows, setRows] = useState<PropertyRow[]>([])
	const [nextKey, setNextKey] = useState(1)
	const [serverError, setServerError] = useState<string | null>(null)

	// Each time the dialog opens it starts from the proposal, or from nothing.
	useEffect(() => {
		if (!open) return
		setStep('form')
		setServerError(null)
		setName(initial?.name ?? '')
		setStatuses(initial?.statuses?.join(', ') ?? '')
		const props = initial?.properties ?? []
		setRows(
			props.map((p, i) => ({
				key: i,
				name: p.name,
				type: p.type,
				options: p.values?.join(', ') ?? '',
			})),
		)
		setNextKey(props.length)
	}, [open, initial])

	const proposal: ItemTypeProposal = {
		name: name.trim(),
		...(splitList(statuses).length > 0 ? { statuses: splitList(statuses) } : {}),
		...(rows.some((r) => r.name.trim())
			? {
					properties: rows
						.filter((r) => r.name.trim())
						.map((r) => ({
							name: r.name.trim(),
							type: r.type,
							...(r.type === 'enum' ? { values: splitList(r.options) } : {}),
						})),
				}
			: {}),
	}
	const planned = name.trim() ? planItemType(proposal, settings, takenTypeIds) : null
	const plan: ItemTypePlan | null = planned?.ok ? planned.plan : null
	const problem = planned && !planned.ok ? planned.error.message : null

	const updateRow = (key: number, patch: Partial<PropertyRow>) =>
		setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)))

	const handleCreate = async () => {
		if (!plan) return
		setServerError(null)
		try {
			const created = await createType.mutateAsync(proposal)
			onOpenChange(false)
			onCreated(created.id, created.display_name)
		} catch (err) {
			setServerError(err instanceof ApiError ? err.message : t('list.addType.failed'))
			setStep('form')
		}
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent>
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>
						{step === 'form'
							? t('list.addType.title')
							: plan
								? t('list.addType.confirmTitle', { name: plan.displayName })
								: t('list.addType.confirmTitleFallback')}
					</ResponsiveDialogTitle>
					<ResponsiveDialogDescription className={step === 'form' ? 'sr-only' : undefined}>
						{step === 'form' ? t('list.addType.formHint') : t('list.addType.confirmHint')}
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>

				{step === 'form' ? (
					<form
						className="space-y-4"
						onSubmit={(e) => {
							e.preventDefault()
							if (plan) setStep('confirm')
						}}
					>
						<div className="space-y-1.5">
							<Label htmlFor="item-type-name">{t('list.addType.name')}</Label>
							<Input
								id="item-type-name"
								type="text"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={t('list.addType.namePlaceholder')}
								maxLength={50}
								autoFocus
							/>
							{problem && <p className="text-xs text-error">{problem}</p>}
						</div>
						<div className="space-y-1.5">
							<Label htmlFor="item-type-statuses">{t('list.addType.statuses')}</Label>
							<Input
								id="item-type-statuses"
								type="text"
								value={statuses}
								onChange={(e) => setStatuses(e.target.value)}
								placeholder={t('list.addType.statusesPlaceholder', {
									statuses: ITEM_TYPE_DEFAULT_STATUSES.join(', '),
								})}
							/>
						</div>
						<div className="space-y-2">
							<span className="settings-label block">{t('list.addType.properties')}</span>
							{rows.map((row) => (
								<div key={row.key} className="space-y-2 rounded-lg border border-border p-2.5">
									<div className="flex items-center gap-2">
										<Input
											type="text"
											value={row.name}
											onChange={(e) => updateRow(row.key, { name: e.target.value })}
											placeholder={t('list.addType.propertyName')}
											aria-label={t('list.addType.propertyName')}
										/>
										<Button
											type="button"
											variant="ghost"
											size="icon"
											aria-label={t('list.addType.removeProperty')}
											onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
										>
											<X size={14} aria-hidden />
										</Button>
									</div>
									<PropertyTypeGrid
										value={row.type}
										onChange={(type) => updateRow(row.key, { type })}
										aria-label={t('list.addType.propertyType')}
									/>
									{row.type === 'enum' && (
										<Input
											type="text"
											value={row.options}
											onChange={(e) => updateRow(row.key, { options: e.target.value })}
											placeholder={t('list.addType.optionsPlaceholder')}
											aria-label={t('list.addType.propertyOptions')}
										/>
									)}
								</div>
							))}
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => {
									setRows((prev) => [
										...prev,
										{ key: nextKey, name: '', type: 'text', options: '' },
									])
									setNextKey((k) => k + 1)
								}}
							>
								<Plus size={14} aria-hidden className="mr-1" />
								{t('list.addType.addProperty')}
							</Button>
						</div>
						{serverError && <p className="text-xs text-error">{serverError}</p>}
						<ResponsiveDialogFooter>
							<Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
								{t('shared:action.cancel')}
							</Button>
							<Button type="submit" disabled={!plan}>
								{t('list.addType.review')}
							</Button>
						</ResponsiveDialogFooter>
					</form>
				) : (
					plan && (
						<div className="space-y-4">
							<dl className="space-y-3 text-sm">
								<div>
									<dt className="settings-label">{t('list.addType.name')}</dt>
									<dd>{plan.displayName}</dd>
								</div>
								<div>
									<dt className="settings-label">{t('list.addType.statuses')}</dt>
									<dd>{plan.statuses.join(', ')}</dd>
								</div>
								<div>
									<dt className="settings-label">{t('list.addType.properties')}</dt>
									<dd>
										{plan.properties.length === 0
											? t('list.addType.noProperties')
											: plan.properties
													.map(
														(p) =>
															`${p.name} (${propertyTypeLabel(p.type)}${p.values ? `: ${p.values.join(', ')}` : ''})`,
													)
													.join(', ')}
									</dd>
								</div>
							</dl>
							<p className="text-sm text-muted-foreground">
								{t('list.addType.willAppear', { name: plan.displayName })}
							</p>
							<ResponsiveDialogFooter>
								<Button type="button" variant="ghost" onClick={() => setStep('form')}>
									{t('shared:action.back')}
								</Button>
								<Button type="button" onClick={handleCreate} disabled={createType.isPending}>
									{t('list.addType.add', { name: plan.displayName })}
								</Button>
							</ResponsiveDialogFooter>
						</div>
					)
				)}
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
