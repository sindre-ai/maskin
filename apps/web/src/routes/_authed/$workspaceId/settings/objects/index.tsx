import { AddItemTypeDialog, parseItemTypeProposal } from '@/components/objects/add-item-type-dialog'
import { PropertyTypeGrid, propertyTypeLabel } from '@/components/objects/property-type-grid'
import { TypeRulesEditor } from '@/components/objects/type-rules-editor'
import { SettingsLinkRow } from '@/components/settings/settings-link-row'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { EmptyState } from '@/components/shared/empty-state'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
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
import { useAvailableObjectTypes } from '@/hooks/use-available-object-types'
import { useCanWrite } from '@/hooks/use-can-write'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import { ApiError } from '@/lib/api'
import { relationshipTypeLabel } from '@/lib/constants'
import { errorSentence } from '@/lib/error-sentence'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useWorkspace } from '@/lib/workspace-context'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import { type ItemTypeSettings, type TypeRules, resolveFields } from '@maskin/shared'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { ChevronRight, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'

interface FieldDefinition {
	name: string
	type: 'text' | 'number' | 'date' | 'enum' | 'boolean'
	required?: boolean
	values?: string[]
}

const ADD_TYPE_ADMIN_ONLY = 'Only owners and admins can add item types'

export const Route = createFileRoute('/_authed/$workspaceId/settings/objects/')({
	validateSearch: (search: Record<string, unknown>): { type?: string; proposal?: string } => ({
		type: typeof search.type === 'string' ? search.type : undefined,
		// An item type an agent proposed in chat, as JSON. It opens the Add type dialog, prefilled.
		// The router has already turned the JSON into an object by now, so turn it back into text.
		proposal:
			typeof search.proposal === 'string'
				? search.proposal
				: search.proposal && typeof search.proposal === 'object'
					? JSON.stringify(search.proposal)
					: undefined,
	}),
	component: ObjectsPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function ObjectsPage() {
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const updateWorkspace = useUpdateWorkspace(workspaceId)

	const settings = workspace.settings as Record<string, unknown>
	const fieldDefs =
		(settings?.field_definitions as Record<string, FieldDefinition[]> | undefined) ?? {}

	// A to Z by the label people see, not by registration order.
	const objectTypes = useAvailableObjectTypes()
		.map((t) => ({ value: t.value, label: t.label }))
		.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
	const typeValues = objectTypes.map((t) => t.value)
	// No ?type= shows the list of types; a type opens its properties (mockup: Item types).
	const { type: typeParam, proposal: proposalParam } = Route.useSearch()
	const activeType = typeParam && typeValues.includes(typeParam) ? typeParam : undefined
	const navigate = useNavigate()
	const isAdmin = workspace.role === 'owner' || workspace.role === 'admin'
	// Adding a type changes what everyone sees, so only owners and admins can.
	const canAddType = canWrite && isAdmin
	const proposal = useMemo(() => parseItemTypeProposal(proposalParam), [proposalParam])
	const [showAddType, setShowAddType] = useState(proposal !== undefined && canAddType)

	const [showAdd, setShowAdd] = useState(false)
	const [newName, setNewName] = useState('')
	const [newType, setNewType] = useState<FieldDefinition['type']>('text')
	const [newEnumValues, setNewEnumValues] = useState('')

	const currentFields = activeType ? (fieldDefs[activeType] ?? []) : []
	// A child type shows its parent's properties first, marked as inherited, then its own.
	const typeRules = (settings?.type_rules as TypeRules | undefined) ?? {}
	const inheritedFields = activeType
		? resolveFields(activeType, (t) => fieldDefs[t] ?? [], typeRules).inherited
		: []
	const inheritedFrom = activeType ? typeRules[activeType]?.parent_type : undefined
	const inheritedLabel = objectTypes.find((t) => t.value === inheritedFrom)?.label ?? inheritedFrom
	const activeLabel = objectTypes.find((t) => t.value === activeType)?.label ?? ''
	const trimmedName = newName.trim()
	const isDuplicate = currentFields.some((f) => f.name === trimmedName)

	const resetForm = () => {
		setNewName('')
		setNewType('text')
		setNewEnumValues('')
	}

	const handleAdd = () => {
		if (!canWrite || !activeType || !trimmedName || isDuplicate) return

		const newField: FieldDefinition = {
			name: trimmedName,
			type: newType,
			...(newType === 'enum' && newEnumValues.trim()
				? {
						values: newEnumValues
							.split(',')
							.map((v) => v.trim())
							.filter(Boolean),
					}
				: {}),
		}

		const updatedDefs = {
			...fieldDefs,
			[activeType]: [...currentFields, newField],
		}

		updateWorkspace.mutate(
			{ settings: { ...settings, field_definitions: updatedDefs } },
			{
				// The server refuses a property past the type's limit and says so.
				onError: (err) => toast.error(errorSentence(err, 'Could not add the property.')),
			},
		)
		resetForm()
		setShowAdd(false)
	}

	const closeAddType = (open: boolean) => {
		setShowAddType(open)
		// Drop a handled proposal from the address so a refresh does not reopen it.
		if (!open && proposalParam) {
			navigate({
				to: '/$workspaceId/settings/objects',
				params: { workspaceId },
				search: { type: typeParam },
				replace: true,
			})
		}
	}

	return (
		<div className="max-w-[760px]">
			{activeType ? (
				<>
					<SettingsPageTitle title={activeLabel} />
					<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">Properties</h2>
					{inheritedFields.length > 0 && (
						<ul className="mb-3 divide-y divide-border-subtle border-y border-border-subtle">
							{inheritedFields.map((field) => (
								<li
									key={field.name}
									className="flex min-h-11 items-center justify-between gap-4 px-2 py-3.5"
								>
									<span className="text-[15px] font-medium leading-tight">
										{field.name}
										{field.required ? ' (required)' : ''}
									</span>
									<span className="text-[13px] text-muted-foreground">
										{propertyTypeLabel(field.type as FieldDefinition['type'])} · inherited from{' '}
										{inheritedLabel}
									</span>
								</li>
							))}
						</ul>
					)}
					{currentFields.length === 0 ? (
						<div className="border-y border-border-subtle">
							<EmptyState
								title={`No properties for ${activeLabel.toLowerCase()} items`}
								description="Create a property to add structured data to your items"
							/>
						</div>
					) : (
						<ul className="divide-y divide-border-subtle border-y border-border-subtle">
							{currentFields.map((field) => (
								<li key={field.name}>
									<SettingsLinkRow
										title={field.name}
										description={`${propertyTypeLabel(field.type)}${field.values ? ` · ${field.values.join(', ')}` : ''}`}
										to="/$workspaceId/settings/objects/$propertyName"
										params={{ workspaceId, propertyName: field.name }}
										search={{ type: activeType }}
									/>
								</li>
							))}
						</ul>
					)}
					<div className="mt-5 flex gap-2 px-2">
						<ViewerTooltip className="inline-flex shrink-0">
							<Button className={PILL_BUTTON} disabled={!canWrite} onClick={() => setShowAdd(true)}>
								<Plus size={14} aria-hidden className="mr-1" />
								Add property
							</Button>
						</ViewerTooltip>
						<Button asChild variant="outline" className={PILL_BUTTON}>
							<Link to="/$workspaceId/settings/objects" params={{ workspaceId }} search={{}}>
								All item types
							</Link>
						</Button>
					</div>
					<TypeRulesEditor
						key={activeType}
						workspaceId={workspaceId}
						settings={settings}
						type={activeType}
						typeLabel={activeLabel}
						linkTypeOptions={objectTypes}
						canEdit={canAddType}
					/>
				</>
			) : (
				<>
					<SettingsPageTitle title="Item types" subtitle="What your agents can create and track." />
					<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">Types</h2>
					<ul className="divide-y divide-border-subtle border-y border-border-subtle">
						{objectTypes.map((t) => {
							const count = (fieldDefs[t.value] ?? []).length
							return (
								<li key={t.value}>
									<Link
										to="/$workspaceId/settings/objects"
										params={{ workspaceId }}
										search={{ type: t.value }}
										className="flex min-h-11 items-center justify-between gap-4 px-2 py-3.5 transition-colors hover:bg-secondary/60"
									>
										<span className="text-[15px] font-medium leading-tight">{t.label}</span>
										<span className="flex items-center gap-2 text-[13px] text-muted-foreground">
											{count} {count === 1 ? 'property' : 'properties'}
											<ChevronRight size={18} aria-hidden />
										</span>
									</Link>
								</li>
							)
						})}
					</ul>
					<div className="mt-5 px-2">
						<ViewerTooltip className="inline-flex shrink-0">
							<Button
								className={PILL_BUTTON}
								disabled={!canAddType}
								title={canWrite && !isAdmin ? ADD_TYPE_ADMIN_ONLY : undefined}
								onClick={() => setShowAddType(true)}
							>
								<Plus size={14} aria-hidden className="mr-1" />
								Add type
							</Button>
						</ViewerTooltip>
						{canWrite && !isAdmin && (
							<p className="mt-2 text-xs text-muted-foreground">
								{ADD_TYPE_ADMIN_ONLY}. Ask an owner or admin to add one, or to change your role.
							</p>
						)}
					</div>
				</>
			)}

			{!activeType && (
				<>
					<h2 className="px-2 pt-8 pb-1.5 text-[15px] font-semibold text-foreground">Extensions</h2>
					<div className="border-y border-border-subtle">
						<SettingsLinkRow
							title="Extensions"
							description="Calendar, webhooks, CRM and MCP add types and fields."
							to="/$workspaceId/settings/extensions"
							params={{ workspaceId }}
						/>
					</div>
				</>
			)}

			<AddItemTypeDialog
				open={showAddType}
				onOpenChange={closeAddType}
				workspaceId={workspaceId}
				settings={settings as ItemTypeSettings}
				takenTypeIds={typeValues}
				initial={proposal}
				onCreated={(typeId, displayName) => {
					toast.success(`${displayName} added`)
					navigate({
						to: '/$workspaceId/settings/objects',
						params: { workspaceId },
						search: { type: typeId },
						replace: true,
					})
				}}
			/>

			<ResponsiveDialog
				open={showAdd}
				onOpenChange={(open) => {
					setShowAdd(open)
					if (!open) resetForm()
				}}
			>
				<ResponsiveDialogContent>
					<ResponsiveDialogHeader>
						<ResponsiveDialogTitle>Add property</ResponsiveDialogTitle>
						<ResponsiveDialogDescription className="sr-only">
							Name the property and pick what kind of value it holds.
						</ResponsiveDialogDescription>
					</ResponsiveDialogHeader>
					<form
						className="space-y-4"
						onSubmit={(e) => {
							e.preventDefault()
							handleAdd()
						}}
					>
						<div className="space-y-1.5">
							<Label htmlFor="property-name">Name</Label>
							<Input
								id="property-name"
								type="text"
								value={newName}
								onChange={(e) => setNewName(e.target.value)}
								placeholder="e.g. Budget"
								autoFocus
							/>
							{isDuplicate && (
								<p className="text-xs text-error">
									{activeLabel} already has a property called {trimmedName}.
								</p>
							)}
						</div>
						<div className="space-y-1.5">
							<span className="settings-label block">Type</span>
							<PropertyTypeGrid value={newType} onChange={setNewType} />
						</div>
						{newType === 'enum' && (
							<div className="space-y-1.5">
								<Label htmlFor="property-options">Options</Label>
								<Input
									id="property-options"
									type="text"
									value={newEnumValues}
									onChange={(e) => setNewEnumValues(e.target.value)}
									placeholder="Comma-separated, e.g. low, medium, high"
								/>
							</div>
						)}
						<ResponsiveDialogFooter>
							<Button type="button" variant="ghost" onClick={() => setShowAdd(false)}>
								Cancel
							</Button>
							<Button
								type="submit"
								disabled={!trimmedName || isDuplicate || updateWorkspace.isPending || !canWrite}
							>
								Add property
							</Button>
						</ResponsiveDialogFooter>
					</form>
				</ResponsiveDialogContent>
			</ResponsiveDialog>

			{/* Relationship types section */}
			{!activeType && (
				<div className="mt-8 border-t border-border px-2 pt-6">
					<RelationshipTypesEditor workspace={workspace} workspaceId={workspaceId} />
				</div>
			)}
		</div>
	)
}

function RelationshipTypesEditor({
	workspace,
	workspaceId,
}: {
	workspace: import('@/lib/api').WorkspaceWithRole
	workspaceId: string
}) {
	const canWrite = useCanWrite()
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const [newType, setNewType] = useState('')

	const settings = workspace.settings as Record<string, unknown>
	const relationshipTypes = (settings?.relationship_types as string[] | undefined) ?? [
		'informs',
		'breaks_into',
		'blocks',
		'relates_to',
		'duplicates',
	]

	const handleAdd = () => {
		const trimmed = newType.trim().toLowerCase().replace(/\s+/g, '_')
		if (!canWrite || !trimmed || relationshipTypes.includes(trimmed)) return
		const updated = [...relationshipTypes, trimmed]
		updateWorkspace.mutate({
			settings: { ...settings, relationship_types: updated },
		})
		setNewType('')
	}

	const handleRemove = (type: string) => {
		if (!canWrite) return
		const updated = relationshipTypes.filter((t) => t !== type)
		updateWorkspace.mutate({
			settings: { ...settings, relationship_types: updated },
		})
	}

	return (
		<div>
			<h2 className="settings-label mb-3">Relationship types</h2>
			<div className="flex flex-wrap gap-1.5 mb-2">
				{relationshipTypes.map((type) => (
					<span
						key={type}
						className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-secondary px-3 text-xs text-foreground"
					>
						{relationshipTypeLabel(type)}
						<button
							type="button"
							className="text-muted-foreground hover:text-error ml-0.5 disabled:pointer-events-none disabled:opacity-50"
							onClick={() => handleRemove(type)}
							disabled={!canWrite}
							title={canWrite ? `Remove ${type}` : VIEWER_READ_ONLY_MESSAGE}
						>
							×
						</button>
					</span>
				))}
			</div>
			<div className="flex gap-2">
				<Input
					type="text"
					value={newType}
					onChange={(e) => setNewType(e.target.value)}
					onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
					placeholder={canWrite ? 'New relationship type' : VIEWER_READ_ONLY_MESSAGE}
					disabled={!canWrite}
					className="flex-1"
				/>
				<ViewerTooltip>
					<Button
						variant="secondary"
						onClick={handleAdd}
						disabled={!newType.trim() || updateWorkspace.isPending || !canWrite}
					>
						Add
					</Button>
				</ViewerTooltip>
			</div>
		</div>
	)
}
