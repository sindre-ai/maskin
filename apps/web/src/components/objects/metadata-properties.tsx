import { type FieldDefinition, FieldValueInput } from '@/components/objects/field-value-input'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { useCanWrite } from '@/hooks/use-can-write'
import { useUpdateObject } from '@/hooks/use-objects'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import type { ObjectResponse, WorkspaceWithRole } from '@/lib/api'
import i18n from '@/lib/i18n'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import type { SafeJsonValue, SafeMetadata } from '@maskin/shared'
import { Calendar, CheckSquare, Hash, List, Type, X } from 'lucide-react'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function MetadataPropertiesView({
	object,
	workspace,
	onUpdateMetadata,
	onRemoveMetadata,
	onCreateField,
}: {
	object: ObjectResponse
	workspace: WorkspaceWithRole
	onUpdateMetadata: (id: string, metadata: SafeMetadata) => void
	onRemoveMetadata: (id: string, key: string) => void
	onCreateField?: (
		workspace: WorkspaceWithRole,
		objectType: string,
		field: FieldDefinition,
		updatedSettings: Record<string, unknown>,
	) => void
}) {
	const { t } = useTranslation('objects')
	const [showAddMenu, setShowAddMenu] = useState(false)
	const [showCreateForm, setShowCreateForm] = useState(false)
	const canWrite = useCanWrite()
	const addButtonRef = useRef<HTMLButtonElement>(null)
	const menuWasOpen = useRef(false)

	// Whenever the add menu closes, hand focus back to + Add property.
	useEffect(() => {
		if (showAddMenu) {
			menuWasOpen.current = true
		} else if (menuWasOpen.current) {
			menuWasOpen.current = false
			addButtonRef.current?.focus()
		}
	}, [showAddMenu])

	const settings = workspace.settings as Record<string, unknown>
	const fieldDefs =
		(settings?.field_definitions as Record<string, FieldDefinition[]> | undefined)?.[object.type] ??
		[]

	const metadata = object.metadata ?? {}
	const metaEntries = Object.entries(metadata).filter(([key]) => !key.startsWith('_'))

	// Fields defined but not yet set on this object
	const existingKeys = new Set(Object.keys(metadata))
	const unsetFields = fieldDefs.filter((f) => !existingKeys.has(f.name))

	const handleUpdate = (key: string, value: SafeJsonValue) => {
		onUpdateMetadata(object.id, { ...metadata, [key]: value })
	}

	const handleRemove = (key: string) => {
		onRemoveMetadata(object.id, key)
	}

	const handleAddField = (field: FieldDefinition) => {
		const defaultValue = getDefaultValue(field)
		handleUpdate(field.name, defaultValue)
		setShowAddMenu(false)
	}

	const handleFieldCreated = (field: FieldDefinition) => {
		const defaultValue = getDefaultValue(field)
		handleUpdate(field.name, defaultValue)
		setShowCreateForm(false)
		setShowAddMenu(false)
	}

	const handleSaveField = (field: FieldDefinition) => {
		if (!onCreateField) return

		const existingDefs =
			(settings?.field_definitions as Record<string, FieldDefinition[]> | undefined) ?? {}
		const typeFields = existingDefs[object.type] ?? []

		if (typeFields.some((f) => f.name === field.name)) return

		const updatedDefs = {
			...existingDefs,
			[object.type]: [...typeFields, field],
		}

		onCreateField(workspace, object.type, field, {
			...settings,
			field_definitions: updatedDefs,
		})
	}

	if (metaEntries.length === 0 && unsetFields.length === 0 && !showAddMenu) {
		return (
			<div className="space-y-1">
				<p className="text-xs text-muted-foreground">{t('detail.props.noFields')}</p>
				<ViewerTooltip>
					<Button
						ref={addButtonRef}
						variant="outline"
						size="sm"
						className="h-auto rounded-lg px-2.5 py-[5px] text-[11.5px] font-semibold text-muted-foreground"
						disabled={!canWrite}
						onClick={() => setShowAddMenu(true)}
					>
						{t('detail.props.addProperty')}
					</Button>
				</ViewerTooltip>
			</div>
		)
	}

	return (
		<div className="space-y-1 w-full">
			{metaEntries.map(([key, value]) => {
				const fieldDef = fieldDefs.find((f) => f.name === key)
				const href = buildValueHref(key, value, metadata)
				return (
					<PropertyRow
						key={key}
						name={key}
						value={value}
						fieldDef={fieldDef}
						href={href}
						onUpdate={(v) => handleUpdate(key, v)}
						onRemove={() => handleRemove(key)}
					/>
				)
			})}

			{/* Add property button / menu */}
			{showAddMenu ? (
				<AddPropertyMenu
					unsetFields={unsetFields}
					onSelectField={handleAddField}
					onCreateNew={() => setShowCreateForm(true)}
					onClose={() => {
						setShowAddMenu(false)
						setShowCreateForm(false)
					}}
					showCreateForm={showCreateForm}
					workspace={workspace}
					objectType={object.type}
					onFieldCreated={handleFieldCreated}
					onSaveField={onCreateField ? handleSaveField : undefined}
				/>
			) : (
				<ViewerTooltip>
					<Button
						ref={addButtonRef}
						variant="outline"
						size="sm"
						className="mt-1.5 h-auto self-start rounded-lg px-2.5 py-[5px] text-[11.5px] font-semibold text-muted-foreground"
						disabled={!canWrite}
						onClick={() => setShowAddMenu(true)}
					>
						{t('detail.props.addProperty')}
					</Button>
				</ViewerTooltip>
			)}
		</div>
	)
}

export function MetadataProperties({ object }: { object: ObjectResponse }) {
	const { workspaceId, workspace } = useWorkspace()
	const updateObject = useUpdateObject(workspaceId)
	const updateWorkspace = useUpdateWorkspace(workspace.id)

	const handleUpdateMetadata = (id: string, metadata: SafeMetadata) => {
		updateObject.mutate({ id, data: { metadata } })
	}

	const handleRemoveMetadata = (id: string, key: string) => {
		const next = { ...object.metadata }
		delete next[key]
		updateObject.mutate({ id, data: { metadata: next } })
	}

	const handleCreateField = (
		_workspace: WorkspaceWithRole,
		_objectType: string,
		_field: FieldDefinition,
		updatedSettings: Record<string, unknown>,
	) => {
		updateWorkspace.mutate({ settings: updatedSettings })
	}

	return (
		<MetadataPropertiesView
			object={object}
			workspace={workspace}
			onUpdateMetadata={handleUpdateMetadata}
			onRemoveMetadata={handleRemoveMetadata}
			onCreateField={handleCreateField}
		/>
	)
}

function PropertyRow({
	name,
	value,
	fieldDef,
	href,
	onUpdate,
	onRemove,
}: {
	name: string
	value: SafeJsonValue
	fieldDef?: FieldDefinition
	href?: string
	onUpdate: (value: SafeJsonValue) => void
	onRemove: () => void
}) {
	const { t } = useTranslation('objects')
	const [editing, setEditing] = useState(false)
	const canWrite = useCanWrite()
	const type = fieldDef?.type ?? inferType(value)
	const displayClass =
		'block w-full text-left text-[12.5px] text-secondary-foreground whitespace-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'

	return (
		<div className="group flex items-center gap-2.5 rounded-lg px-2 py-[7px] hover:bg-muted/60">
			<span className="w-[88px] shrink-0 truncate text-[11.5px] text-muted-foreground" title={name}>
				{name}
			</span>
			<div className="flex-1 min-w-0">
				{editing ? (
					<PropertyEditor
						type={type}
						value={value}
						fieldDef={fieldDef}
						onSave={(v) => {
							onUpdate(v)
							setEditing(false)
						}}
						onCancel={() => setEditing(false)}
					/>
				) : href ? (
					<a
						href={href}
						target="_blank"
						rel="noopener noreferrer"
						className={`${displayClass} underline decoration-dotted underline-offset-2`}
					>
						{formatDisplay(value, type)}
					</a>
				) : (
					<button
						type="button"
						className={displayClass}
						disabled={!canWrite}
						onClick={() => setEditing(true)}
					>
						{formatDisplay(value, type)}
					</button>
				)}
			</div>
			<ViewerTooltip>
				<Button
					variant="ghost"
					size="icon"
					disabled={!canWrite}
					/* Always tappable on touch; fades behind hover on sm+. */
					/* Hover-only on pointer devices; always tappable on touch, where
				   there is no hover to reveal it. */
					className="size-5 shrink-0 text-border opacity-100 transition-opacity hover:text-destructive focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
					onClick={onRemove}
					title={t('detail.props.removeProperty')}
					aria-label={t('detail.props.removeNamed', { name })}
				>
					<X className="h-3 w-3" />
				</Button>
			</ViewerTooltip>
		</div>
	)
}

function PropertyEditor({
	type,
	value,
	fieldDef,
	onSave,
	onCancel,
}: {
	type: string
	value: SafeJsonValue
	fieldDef?: FieldDefinition
	onSave: (value: SafeJsonValue) => void
	onCancel: () => void
}) {
	const { t } = useTranslation('objects')
	const [draft, setDraft] = useState(String(value ?? ''))

	const commit = (raw: string) => {
		switch (type) {
			case 'number': {
				const num = Number(raw)
				if (!Number.isNaN(num)) onSave(num)
				else onCancel()
				break
			}
			case 'boolean':
				onSave(raw === 'true')
				break
			case 'date':
				onSave(raw || null)
				break
			default:
				onSave(raw)
		}
	}

	const isSelect = type === 'boolean' || type === 'enum'
	// Selects and the date picker commit as soon as a value is chosen; free-text
	// inputs commit on blur / Enter so the user can finish typing first.
	const commitsOnChange = isSelect || type === 'date'
	const inputWidth =
		type === 'date' ? 'w-full sm:w-32' : type === 'number' ? 'w-full sm:w-24' : 'w-full'

	return (
		<FieldValueInput
			type={type as FieldDefinition['type']}
			value={draft}
			fieldDef={fieldDef}
			placeholder={t('detail.props.selectPlaceholder')}
			onChange={(v) => {
				setDraft(v)
				if (commitsOnChange) commit(v)
			}}
			autoFocus={!isSelect}
			selectDefaultOpen={isSelect}
			onSelectOpenChange={
				isSelect
					? (open) => {
							if (!open) onCancel()
						}
					: undefined
			}
			onBlur={commitsOnChange ? onCancel : () => commit(draft)}
			onKeyDown={
				commitsOnChange
					? undefined
					: (e) => {
							if (e.key === 'Enter') commit(draft)
							if (e.key === 'Escape') onCancel()
						}
			}
			className={isSelect ? undefined : `h-6 text-xs px-2 py-0.5 ${inputWidth}`}
		/>
	)
}

function AddPropertyMenu({
	unsetFields,
	onSelectField,
	onCreateNew,
	onClose,
	showCreateForm,
	workspace,
	objectType,
	onFieldCreated,
	onSaveField,
}: {
	unsetFields: FieldDefinition[]
	onSelectField: (field: FieldDefinition) => void
	onCreateNew: () => void
	onClose: () => void
	showCreateForm: boolean
	workspace: WorkspaceWithRole
	objectType: string
	onFieldCreated: (field: FieldDefinition) => void
	onSaveField?: (field: FieldDefinition) => void
}) {
	const { t } = useTranslation('objects')
	const menuRef = useRef<HTMLDivElement>(null)

	// The + Add property button unmounts when the menu opens, so move focus into
	// the menu to let Esc reach it.
	useEffect(() => {
		if (!showCreateForm) menuRef.current?.focus()
	}, [showCreateForm])

	if (showCreateForm) {
		return (
			<CreateFieldForm
				workspace={workspace}
				objectType={objectType}
				onCreated={onFieldCreated}
				onCancel={onClose}
				onSaveField={onSaveField}
			/>
		)
	}

	return (
		<div
			ref={menuRef}
			tabIndex={-1}
			onKeyDown={(e) => closeOnEscape(e, onClose)}
			className="rounded border border-border bg-card p-2 text-xs space-y-1 w-full sm:w-fit outline-none"
		>
			{unsetFields.length > 0 && (
				<>
					<p className="text-muted-foreground px-1 text-[10px] uppercase tracking-wider">
						{t('detail.props.definedFields')}
					</p>
					{unsetFields.map((field) => (
						<Button
							key={field.name}
							variant="ghost"
							className="justify-start"
							onClick={() => onSelectField(field)}
						>
							<FieldTypeIcon type={field.type} />
							<span>{field.name}</span>
							<span className="text-muted-foreground text-[10px]">
								({t(`detail.props.fieldType.${field.type}`, { defaultValue: field.type })})
							</span>
						</Button>
					))}
					<Separator className="my-1" />
				</>
			)}
			<Button variant="ghost" className="justify-start text-primary" onClick={onCreateNew}>
				{t('detail.props.createNewPlus')}
			</Button>
			<Button variant="ghost" size="sm" onClick={onClose}>
				{t('detail.props.cancel')}
			</Button>
		</div>
	)
}

function CreateFieldForm({
	workspace,
	objectType,
	onCreated,
	onCancel,
	onSaveField,
}: {
	workspace: WorkspaceWithRole
	objectType: string
	onCreated: (field: FieldDefinition) => void
	onCancel: () => void
	onSaveField?: (field: FieldDefinition) => void
}) {
	const { t } = useTranslation('objects')
	const [name, setName] = useState('')
	const [type, setType] = useState<FieldDefinition['type']>('text')
	const [enumValues, setEnumValues] = useState('')
	const [isPending, setIsPending] = useState(false)

	const handleCreate = () => {
		const trimmedName = name.trim()
		if (!trimmedName) return

		const newField: FieldDefinition = {
			name: trimmedName,
			type,
			...(type === 'enum' && enumValues.trim()
				? {
						values: enumValues
							.split(',')
							.map((v) => v.trim())
							.filter(Boolean),
					}
				: {}),
		}

		// Check for duplicate
		const settings = workspace.settings as Record<string, unknown>
		const existingDefs =
			(settings?.field_definitions as Record<string, FieldDefinition[]> | undefined) ?? {}
		const typeFields = existingDefs[objectType] ?? []
		if (typeFields.some((f) => f.name === trimmedName)) return

		if (onSaveField) {
			setIsPending(true)
			onSaveField(newField)
			onCreated(newField)
		}
	}

	const createOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
		e.preventDefault()
		handleCreate()
	}

	return (
		<div
			onKeyDown={(e) => closeOnEscape(e, onCancel)}
			className="rounded border border-border bg-card p-2 text-xs space-y-2"
		>
			<p className="text-muted-foreground text-[10px] uppercase tracking-wider px-1">
				{t('detail.props.createNew')}
			</p>
			<Input
				type="text"
				value={name}
				onChange={(e) => setName(e.target.value)}
				onKeyDown={createOnEnter}
				placeholder={t('detail.props.namePlaceholder')}
				className="h-7 text-xs"
				autoFocus
			/>
			<div className="flex gap-1 flex-wrap">
				{(['text', 'number', 'date', 'boolean', 'enum'] as const).map((fieldType) => (
					<Button
						key={fieldType}
						variant={type === fieldType ? 'default' : 'secondary'}
						size="sm"
						onClick={() => setType(fieldType)}
					>
						{t(`detail.props.fieldType.${fieldType}`)}
					</Button>
				))}
			</div>
			{type === 'enum' && (
				<Input
					type="text"
					value={enumValues}
					onChange={(e) => setEnumValues(e.target.value)}
					onKeyDown={createOnEnter}
					placeholder={t('detail.props.optionsPlaceholder')}
					className="h-7 text-xs"
				/>
			)}
			<div className="flex justify-end gap-2">
				<Button variant="ghost" size="sm" onClick={onCancel}>
					{t('detail.props.cancel')}
				</Button>
				<Button size="sm" disabled={!name.trim() || isPending} onClick={handleCreate}>
					{isPending ? t('detail.props.creating') : t('detail.props.create')}
				</Button>
			</div>
		</div>
	)
}

// Esc closes the add flow without also closing whatever sits around it.
function closeOnEscape(e: KeyboardEvent, close: () => void) {
	if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
	e.stopPropagation()
	close()
}

function FieldTypeIcon({ type }: { type: string }) {
	const icons: Record<string, typeof Type> = {
		text: Type,
		number: Hash,
		date: Calendar,
		boolean: CheckSquare,
		enum: List,
	}
	const Icon = icons[type] ?? Type
	return <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
}

export function buildValueHref(
	key: string,
	value: SafeJsonValue,
	metadata: SafeMetadata,
): string | undefined {
	if (key !== 'branch' || typeof value !== 'string' || !value) return undefined
	const repo = metadata.repo
	if (typeof repo !== 'string' || !repo) return undefined
	let repoUrl: URL
	try {
		repoUrl = new URL(repo)
	} catch {
		return undefined
	}
	if (repoUrl.protocol !== 'https:' || repoUrl.hostname !== 'github.com') return undefined
	const base = repo.replace(/\/+$/, '')
	return `${base}/tree/${encodeURIComponent(value)}`
}

function inferType(value: unknown): string {
	if (typeof value === 'boolean') return 'boolean'
	if (typeof value === 'number') return 'number'
	if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
		return 'date'
	}
	return 'text'
}

function formatDisplay(value: unknown, type: string): string {
	if (value === null || value === undefined) return i18n.t('objects:detail.props.empty')
	if (type === 'boolean')
		return value ? i18n.t('objects:detail.value.yes') : i18n.t('objects:detail.value.no')
	if (type === 'date' && typeof value === 'string') {
		try {
			return new Date(value).toLocaleDateString(uiLocale())
		} catch {
			return String(value)
		}
	}
	return String(value)
}

function getDefaultValue(field: FieldDefinition): SafeJsonValue {
	switch (field.type) {
		case 'boolean':
			return false
		case 'number':
			return 0
		case 'date':
			return new Date().toISOString().slice(0, 10)
		case 'enum':
			return field.values?.[0] ?? ''
		default:
			return ''
	}
}
