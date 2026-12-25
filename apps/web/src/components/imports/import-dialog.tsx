import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import {
	useConfirmImport,
	useCreateImport,
	useImport,
	useUpdateImportMapping,
} from '@/hooks/use-imports'
import type {
	ColumnMappingInput,
	CsvOptions,
	ImportMappingInput,
	ImportResponse,
	RelationshipMappingInput,
	TypeMappingInput,
} from '@/lib/api'
import { cn } from '@/lib/cn'
import { relationshipTypeLabel } from '@/lib/constants'
import { useWorkspace } from '@/lib/workspace-context'
import { IMPORT_MATCH_ON_RE } from '@maskin/shared'
import { ChevronDown, ChevronRight, FileUp, Link2, Loader2, Plus, Upload, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Step = 'upload' | 'mapping'

const DELIMITER_OPTIONS = [
	{ value: ',', labelKey: 'home.imports.delimiter.comma' },
	{ value: ';', labelKey: 'home.imports.delimiter.semicolon' },
	{ value: '\t', labelKey: 'home.imports.delimiter.tab' },
	{ value: '|', labelKey: 'home.imports.delimiter.pipe' },
]

const NO_MATCH = '__none__'

const ON_MATCH_OPTIONS = [
	{ value: 'skip', labelKey: 'home.imports.onMatch.skip' },
	{ value: 'update', labelKey: 'home.imports.onMatch.update' },
]

const ENCODING_OPTIONS = [
	{ value: 'utf-8', label: 'UTF-8' },
	{ value: 'latin-1', label: 'Latin-1 / ISO-8859-1' },
]

interface ImportDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	onImportStarted?: (importId: string) => void
}

export function ImportDialog({ open, onOpenChange, onImportStarted }: ImportDialogProps) {
	const { t } = useTranslation('leftovers')
	const { workspaceId, workspace } = useWorkspace()
	const [step, setStep] = useState<Step>('upload')
	const [importId, setImportId] = useState<string | undefined>()

	const createImport = useCreateImport(workspaceId)
	const updateMapping = useUpdateImportMapping(workspaceId)
	const confirmImport = useConfirmImport(workspaceId)
	const { data: importData } = useImport(importId, workspaceId)

	const createImportReset = createImport.reset
	const confirmImportReset = confirmImport.reset

	// Reset on close
	useEffect(() => {
		if (!open) {
			setStep('upload')
			setImportId(undefined)
			createImportReset()
			confirmImportReset()
		}
	}, [open, createImportReset, confirmImportReset])

	const handleFileUpload = useCallback(
		async (file: File) => {
			const result = await createImport.mutateAsync(file)
			setImportId(result.id)
			setStep('mapping')
		},
		[createImport],
	)

	const handleConfirm = useCallback(async () => {
		if (!importId) return
		await confirmImport.mutateAsync(importId)
		onImportStarted?.(importId)
		onOpenChange(false)
	}, [importId, confirmImport, onImportStarted, onOpenChange])

	const handleMappingUpdate = useCallback(
		async (mapping: ImportMappingInput) => {
			if (!importId) return
			await updateMapping.mutateAsync({ id: importId, mapping })
		},
		[importId, updateMapping],
	)

	const handleCsvOptionsChange = useCallback(
		async (csvOptions: CsvOptions) => {
			if (!importId) return
			const importRecord = importData ?? createImport.data
			const currentMapping = importRecord?.mapping ?? { typeMappings: [], relationships: [] }
			await updateMapping.mutateAsync({
				id: importId,
				mapping: { ...currentMapping, csvOptions },
			})
		},
		[importId, importData, createImport.data, updateMapping],
	)

	const importRecord = importData ?? createImport.data

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent className="overflow-y-auto md:max-w-2xl md:max-h-[80vh]">
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>{t('home.imports.title')}</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>
						{step === 'upload' && t('home.imports.description.upload')}
						{step === 'mapping' && t('home.imports.description.mapping')}
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>

				{step === 'upload' && (
					<UploadStep onFileUpload={handleFileUpload} isLoading={createImport.isPending} />
				)}

				{step === 'mapping' && importRecord && (
					<MappingStep
						key={importRecord.preview?.columns?.join('\t') ?? ''}
						importRecord={importRecord}
						workspace={workspace}
						onConfirm={handleConfirm}
						onMappingUpdate={handleMappingUpdate}
						onCsvOptionsChange={handleCsvOptionsChange}
						isUpdating={updateMapping.isPending}
					/>
				)}
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

// ── Upload Step ─────────────────────────────────────────────────────────

function UploadStep({
	onFileUpload,
	isLoading,
}: {
	onFileUpload: (file: File) => void
	isLoading: boolean
}) {
	const { t } = useTranslation('leftovers')
	const [isDragging, setIsDragging] = useState(false)
	const inputRef = useRef<HTMLInputElement>(null)

	const handleDrop = useCallback(
		(e: React.DragEvent) => {
			e.preventDefault()
			setIsDragging(false)
			const file = e.dataTransfer.files[0]
			if (file) onFileUpload(file)
		},
		[onFileUpload],
	)

	const handleFileChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			const file = e.target.files?.[0]
			if (file) onFileUpload(file)
		},
		[onFileUpload],
	)

	return (
		<div
			className={cn(
				'flex flex-col items-center justify-center gap-4 rounded-lg border-2 border-dashed p-8 transition-colors',
				isDragging ? 'border-brand bg-brand-subtle' : 'border-border',
				isLoading && 'pointer-events-none opacity-50',
			)}
			onDragOver={(e) => {
				e.preventDefault()
				setIsDragging(true)
			}}
			onDragLeave={() => setIsDragging(false)}
			onDrop={handleDrop}
		>
			{isLoading ? (
				<Loader2 size={32} className="animate-spin text-muted-foreground" />
			) : (
				<Upload size={32} className="text-muted-foreground" />
			)}
			<div className="text-center">
				<p className="text-sm font-medium">
					{isLoading ? t('home.imports.upload.parsing') : t('home.imports.upload.drop')}
				</p>
				<p className="text-xs text-muted-foreground mt-1">{t('home.imports.upload.supports')}</p>
			</div>
			{!isLoading && (
				<Button variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
					<FileUp size={16} />
					{t('home.imports.upload.browse')}
				</Button>
			)}
			<input
				ref={inputRef}
				type="file"
				accept=".csv,.json"
				className="hidden"
				onChange={handleFileChange}
			/>
		</div>
	)
}

// ── Mapping Step ────────────────────────────────────────────────────────

function MappingStep({
	importRecord,
	workspace,
	onConfirm,
	onMappingUpdate,
	onCsvOptionsChange,
	isUpdating,
}: {
	importRecord: ImportResponse
	workspace: { settings: Record<string, unknown> }
	onConfirm: () => void
	onMappingUpdate: (mapping: ImportMappingInput) => void
	onCsvOptionsChange: (csvOptions: CsvOptions) => void
	isUpdating: boolean
}) {
	const { t } = useTranslation('leftovers')
	const mapping = importRecord.mapping
	const preview = importRecord.preview
	const settings = workspace.settings as {
		statuses?: Record<string, string[]>
		field_definitions?: Record<string, { name: string; type: string }[]>
		display_names?: Record<string, string>
		relationship_types?: string[]
	}

	// Valid object types from workspace settings
	const validTypes = useMemo(() => {
		const statuses = settings.statuses ?? {}
		return Object.keys(statuses)
	}, [settings])

	const displayNames = settings.display_names ?? {}
	const relationshipTypes = settings.relationship_types ?? [
		'informs',
		'breaks_into',
		'blocks',
		'relates_to',
		'duplicates',
	]

	// ── Local state for type mappings ─────────────────────────────────
	const [typeMappings, setTypeMappings] = useState<TypeMappingInput[]>(mapping?.typeMappings ?? [])

	// ── Local state for relationships ─────────────────────────────────
	const [localRelationships, setLocalRelationships] = useState<RelationshipMappingInput[]>(
		mapping?.relationships ?? [],
	)
	const [relSectionOpen, setRelSectionOpen] = useState((mapping?.relationships ?? []).length > 0)

	const isFirstRender = useRef(true)
	const lastSentMapping = useRef('')

	// Get target field options for a specific object type
	const getTargetOptions = useCallback(
		(objectType: string) => {
			const options = [
				{ value: 'title', label: t('home.imports.field.title') },
				{ value: 'content', label: t('home.imports.field.content') },
				{ value: 'status', label: t('home.imports.field.status') },
				{ value: 'owner', label: t('home.imports.field.owner') },
				{ value: '__skip__', label: t('home.imports.field.skip') },
			]

			const fieldDefs = settings.field_definitions ?? {}
			const typeDefs = fieldDefs[objectType]
			if (Array.isArray(typeDefs)) {
				for (const fd of typeDefs) {
					options.push({ value: `metadata.${fd.name}`, label: fd.name })
				}
			}

			return options
		},
		[settings, t],
	)

	const handleTargetChange = useCallback(
		(typeMappingIndex: number, sourceColumn: string, newTarget: string) => {
			setTypeMappings((prev) =>
				prev.map((tm, idx) => {
					if (idx !== typeMappingIndex) return tm
					const columns = tm.columns.map((col) =>
						col.sourceColumn === sourceColumn
							? {
									...col,
									targetField:
										newTarget === '__skip__' ? `metadata.${col.sourceColumn}` : newTarget,
									skip: newTarget === '__skip__',
								}
							: col,
					)
					// Drop the match key if its field is no longer mapped
					const stillMapped = columns.some((col) => !col.skip && col.targetField === tm.matchOn)
					return { ...tm, columns, matchOn: stillMapped ? tm.matchOn : undefined }
				}),
			)
		},
		[],
	)

	const handleMatchOnChange = useCallback((typeMappingIndex: number, matchOn: string) => {
		setTypeMappings((prev) =>
			prev.map((tm, idx) =>
				idx === typeMappingIndex
					? { ...tm, matchOn: matchOn === NO_MATCH ? undefined : matchOn }
					: tm,
			),
		)
	}, [])

	const [onMatch, setOnMatch] = useState<'skip' | 'update'>(mapping?.onMatch ?? 'skip')
	const anyMatchKey = typeMappings.some((tm) => tm.matchOn)

	const handleTypeChange = useCallback(
		(typeMappingIndex: number, newType: string) => {
			setTypeMappings((prev) =>
				prev.map((tm, idx) => {
					if (idx !== typeMappingIndex) return tm
					// Drop column mappings that point at the previous type's fields
					// so the Match-existing-on dropdown reflects the new type's metadata.
					const validTargets = new Set(getTargetOptions(newType).map((o) => o.value))
					const columns = tm.columns.map((col) => {
						if (col.skip) return col
						if (validTargets.has(col.targetField)) return col
						return {
							...col,
							targetField: `metadata.${normalize(col.sourceColumn)}`,
							skip: true,
						}
					})
					const stillMatchable = columns.some((col) => !col.skip && col.targetField === tm.matchOn)
					return {
						...tm,
						objectType: newType,
						columns,
						matchOn: stillMatchable ? tm.matchOn : undefined,
						defaultStatus: settings.statuses?.[newType]?.[0],
					}
				}),
			)
		},
		[settings, getTargetOptions],
	)

	const handleAddType = useCallback(() => {
		if (!preview) return
		const usedTypes = new Set(typeMappings.map((tm) => tm.objectType))
		const newType = validTypes.find((t) => !usedTypes.has(t)) ?? validTypes[0] ?? ''
		const columns: ColumnMappingInput[] = preview.columns
			.filter((col: string) => col !== '')
			.map((col: string) => ({
				sourceColumn: col,
				targetField: `metadata.${normalize(col)}`,
				transform: 'none' as const,
				skip: true,
			}))
		setTypeMappings((prev) => [
			...prev,
			{
				objectType: newType,
				columns,
				defaultStatus: settings.statuses?.[newType]?.[0],
			},
		])
	}, [preview, typeMappings, validTypes, settings])

	const handleRemoveType = useCallback((index: number) => {
		setTypeMappings((prev) => prev.filter((_, i) => i !== index))
	}, [])

	// Build the full mapping object from local state
	const buildMapping = useCallback(
		(): ImportMappingInput => ({
			typeMappings,
			relationships: localRelationships,
			...(mapping?.csvOptions ? { csvOptions: mapping.csvOptions } : {}),
			...(anyMatchKey ? { onMatch } : {}),
		}),
		[typeMappings, localRelationships, mapping?.csvOptions, anyMatchKey, onMatch],
	)

	// Save mapping on changes (skip initial render, deduplicate identical updates)
	// biome-ignore lint/correctness/useExhaustiveDependencies: mapping is derived from buildMapping deps, adding it causes refetch loop
	useEffect(() => {
		if (!mapping) return
		if (isFirstRender.current) {
			isFirstRender.current = false
			return
		}
		const updated = buildMapping()
		const serialized = JSON.stringify(updated)
		if (serialized === lastSentMapping.current) return

		const timer = setTimeout(() => {
			lastSentMapping.current = serialized
			onMappingUpdate(updated)
		}, 500)
		return () => clearTimeout(timer)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally excluding `mapping` to avoid refetch loop
	}, [buildMapping, onMappingUpdate])

	// Relationship handlers
	const configuredTypes = useMemo(() => typeMappings.map((tm) => tm.objectType), [typeMappings])

	const handleAddRelationship = useCallback(() => {
		const firstType = configuredTypes[0] ?? ''
		const secondType = configuredTypes[1] ?? configuredTypes[0] ?? ''
		const firstRelType = relationshipTypes.find((rt) => rt !== '') ?? 'relates_to'
		setLocalRelationships((prev) => [
			...prev,
			{
				sourceType: firstType,
				relationshipType: firstRelType,
				targetType: secondType,
			},
		])
		setRelSectionOpen(true)
	}, [configuredTypes, relationshipTypes])

	const handleUpdateRelationship = useCallback(
		(index: number, field: keyof RelationshipMappingInput, value: string) => {
			setLocalRelationships((prev) =>
				prev.map((rel, i) => (i === index ? { ...rel, [field]: value } : rel)),
			)
		},
		[],
	)

	const handleRemoveRelationship = useCallback((index: number) => {
		setLocalRelationships((prev) => prev.filter((_, i) => i !== index))
	}, [])

	// Flush any pending mapping change before confirming. The mapping is debounced by 500 ms
	// so a user who clicks Confirm immediately after picking the type would otherwise import
	// against the previously-saved mapping.
	const [isConfirming, setIsConfirming] = useState(false)
	const handleConfirmClick = useCallback(async () => {
		setIsConfirming(true)
		try {
			const updated = buildMapping()
			const serialized = JSON.stringify(updated)
			if (serialized !== lastSentMapping.current) {
				lastSentMapping.current = serialized
				await onMappingUpdate(updated)
			}
			onConfirm()
		} finally {
			setIsConfirming(false)
		}
	}, [buildMapping, onMappingUpdate, onConfirm])

	if (!mapping || !preview) return null

	// One full sentence per combination, so each language orders the words its own way.
	const withTypes = typeMappings.length > 1
	const withRelationships = localRelationships.length > 0
	const confirmKey = withTypes
		? withRelationships
			? 'home.imports.confirm.rowsTypesRels'
			: 'home.imports.confirm.rowsTypes'
		: withRelationships
			? 'home.imports.confirm.rowsRels'
			: 'home.imports.confirm.rows'
	const confirmLabel = t(confirmKey, { count: preview.totalRows, types: typeMappings.length })

	return (
		<div className="space-y-4">
			{/* Summary */}
			<div className="flex gap-4 text-sm">
				<div>
					<span className="text-muted-foreground">{t('home.imports.summary.rows')}</span>{' '}
					<span className="font-medium">{preview.totalRows}</span>
				</div>
				<div>
					<span className="text-muted-foreground">{t('home.imports.summary.file')}</span>{' '}
					<span className="font-medium">{importRecord.fileName}</span>
				</div>
			</div>

			{/* CSV format options */}
			{importRecord.fileType === 'csv' && (
				<div className="flex gap-3 items-center text-sm border rounded-lg px-3 py-2 bg-muted/30">
					<div className="flex items-center gap-2">
						<span className="text-muted-foreground text-xs">{t('home.imports.csv.delimiter')}</span>
						<Select
							value={mapping.csvOptions?.delimiter ?? ','}
							onValueChange={(v) =>
								onCsvOptionsChange({
									...mapping.csvOptions,
									delimiter: v as CsvOptions['delimiter'],
								})
							}
						>
							<SelectTrigger className="w-[130px] h-7 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{DELIMITER_OPTIONS.map((opt) => (
									<SelectItem key={opt.value} value={opt.value}>
										{t(opt.labelKey)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="flex items-center gap-2">
						<span className="text-muted-foreground text-xs">{t('home.imports.csv.encoding')}</span>
						<Select
							value={mapping.csvOptions?.encoding ?? 'utf-8'}
							onValueChange={(v) =>
								onCsvOptionsChange({
									...mapping.csvOptions,
									encoding: v as CsvOptions['encoding'],
								})
							}
						>
							<SelectTrigger className="w-[170px] h-7 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ENCODING_OPTIONS.map((opt) => (
									<SelectItem key={opt.value} value={opt.value}>
										{opt.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</div>
			)}

			{/* Type mappings */}
			<div className="space-y-3">
				<div className="flex items-center justify-between">
					<span className="text-sm font-medium">{t('home.imports.types.heading')}</span>
					<Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={handleAddType}>
						<Plus size={12} />
						{t('home.imports.types.add')}
					</Button>
				</div>

				{typeMappings.map((tm, tmIndex) => (
					<TypeMappingSection
						// biome-ignore lint/suspicious/noArrayIndexKey: type mappings have no stable ID
						key={tmIndex}
						typeMapping={tm}
						typeMappingIndex={tmIndex}
						validTypes={validTypes}
						displayNames={displayNames}
						targetOptions={getTargetOptions(tm.objectType)}
						sampleRows={preview.sampleRows}
						canRemove={typeMappings.length > 1}
						onTypeChange={handleTypeChange}
						onTargetChange={handleTargetChange}
						onMatchOnChange={handleMatchOnChange}
						onRemove={handleRemoveType}
					/>
				))}

				{anyMatchKey && (
					<div className="flex flex-col gap-2 rounded-lg border px-3 py-2 text-sm sm:flex-row sm:items-center">
						<span className="text-muted-foreground">{t('home.imports.onMatch.label')}</span>
						<Select value={onMatch} onValueChange={(v) => setOnMatch(v as 'skip' | 'update')}>
							<SelectTrigger
								className="w-full sm:w-fit"
								aria-label={t('home.imports.onMatch.aria')}
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ON_MATCH_OPTIONS.map((opt) => (
									<SelectItem key={opt.value} value={opt.value}>
										{t(opt.labelKey)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				)}
			</div>

			{/* Relationships section */}
			<div className="border rounded-lg">
				<div className="flex items-center justify-between w-full px-3 py-2 text-sm font-medium">
					<button
						type="button"
						className="flex items-center gap-2 hover:text-foreground transition-colors"
						onClick={() => setRelSectionOpen((prev) => !prev)}
					>
						{relSectionOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
						<Link2 size={14} />
						{t('home.imports.relationships.heading')}
						{localRelationships.length > 0 && (
							<span className="text-xs bg-muted px-1.5 py-0.5 rounded">
								{localRelationships.length}
							</span>
						)}
					</button>
					<Button
						variant="ghost"
						size="sm"
						className="h-6 px-2 text-xs"
						onClick={handleAddRelationship}
					>
						<Plus size={12} />
						{t('home.imports.relationships.add')}
					</Button>
				</div>

				{relSectionOpen && localRelationships.length > 0 && (
					<div className="border-t px-3 py-2 space-y-2">
						{localRelationships.map((rel, idx) => (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: relationships have no stable ID
								key={idx}
								className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 text-sm"
							>
								<Select
									value={rel.sourceType}
									onValueChange={(v) => handleUpdateRelationship(idx, 'sourceType', v)}
								>
									<SelectTrigger className="flex-1">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{configuredTypes
											.filter((t) => t !== '')
											.map((t) => (
												<SelectItem key={t} value={t}>
													{displayNames[t] ?? t}
												</SelectItem>
											))}
									</SelectContent>
								</Select>

								<Select
									value={rel.relationshipType}
									onValueChange={(v) => handleUpdateRelationship(idx, 'relationshipType', v)}
								>
									<SelectTrigger className="flex-1">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{relationshipTypes
											.filter((rt) => rt !== '')
											.map((rt) => (
												<SelectItem key={rt} value={rt}>
													{relationshipTypeLabel(rt)}
												</SelectItem>
											))}
									</SelectContent>
								</Select>

								<Select
									value={rel.targetType}
									onValueChange={(v) => handleUpdateRelationship(idx, 'targetType', v)}
								>
									<SelectTrigger className="flex-1">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{configuredTypes
											.filter((t) => t !== '')
											.map((t) => (
												<SelectItem key={t} value={t}>
													{displayNames[t] ?? t}
												</SelectItem>
											))}
									</SelectContent>
								</Select>

								<Button
									variant="ghost"
									size="sm"
									className="h-7 w-7 p-0 shrink-0 self-end sm:self-center"
									onClick={() => handleRemoveRelationship(idx)}
								>
									<X size={14} />
								</Button>
							</div>
						))}
					</div>
				)}

				{relSectionOpen && localRelationships.length === 0 && (
					<div className="border-t px-3 py-4 text-center text-xs text-muted-foreground">
						{t('home.imports.relationships.empty')}
					</div>
				)}
			</div>

			<p
				aria-hidden={!isUpdating}
				className={cn(
					'text-xs flex items-center gap-1',
					isUpdating ? 'text-muted-foreground' : 'invisible',
				)}
			>
				<Loader2 size={12} className="animate-spin" /> {t('home.imports.saving')}
			</p>

			<ResponsiveDialogFooter>
				<Button onClick={handleConfirmClick} disabled={isUpdating || isConfirming}>
					{isConfirming ? (
						<>
							<Loader2 size={14} className="animate-spin" /> {t('home.imports.importing')}
						</>
					) : (
						confirmLabel
					)}
				</Button>
			</ResponsiveDialogFooter>
		</div>
	)
}

// ── Type Mapping Section ───────────────────────────────────────────────

function TypeMappingSection({
	typeMapping,
	typeMappingIndex,
	validTypes,
	displayNames,
	targetOptions,
	sampleRows,
	canRemove,
	onTypeChange,
	onTargetChange,
	onMatchOnChange,
	onRemove,
}: {
	typeMapping: TypeMappingInput
	typeMappingIndex: number
	validTypes: string[]
	displayNames: Record<string, string>
	targetOptions: { value: string; label: string }[]
	sampleRows: Record<string, string>[]
	canRemove: boolean
	onTypeChange: (index: number, newType: string) => void
	onTargetChange: (typeMappingIndex: number, sourceColumn: string, newTarget: string) => void
	onMatchOnChange: (typeMappingIndex: number, matchOn: string) => void
	onRemove: (index: number) => void
}) {
	const { t } = useTranslation('leftovers')
	// Fields this type maps that can identify an existing object
	const matchOptions = [
		...new Set(
			typeMapping.columns
				.filter((col) => !col.skip && IMPORT_MATCH_ON_RE.test(col.targetField))
				.map((col) => col.targetField),
		),
	].map((value) => ({
		value,
		label:
			targetOptions.find((opt) => opt.value === value)?.label ?? value.replace(/^metadata\./, ''),
	}))

	return (
		<div className="border rounded-lg overflow-x-auto">
			{/* Type header */}
			<div className="flex flex-wrap items-center gap-2 px-3 py-2 bg-muted/50">
				<Select
					value={typeMapping.objectType}
					onValueChange={(v) => onTypeChange(typeMappingIndex, v)}
				>
					<SelectTrigger className="w-fit">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{validTypes
							.filter((t) => t !== '')
							.map((t) => (
								<SelectItem key={t} value={t}>
									{displayNames[t] ?? t}
								</SelectItem>
							))}
					</SelectContent>
				</Select>
				{matchOptions.length > 0 && (
					<div className="flex items-center gap-2 text-xs">
						<span className="text-muted-foreground">{t('home.imports.match.label')}</span>
						<Select
							value={typeMapping.matchOn ?? NO_MATCH}
							onValueChange={(v) => onMatchOnChange(typeMappingIndex, v)}
						>
							<SelectTrigger className="w-fit" aria-label={t('home.imports.match.label')}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={NO_MATCH}>{t('home.imports.match.none')}</SelectItem>
								{matchOptions.map((opt) => (
									<SelectItem key={opt.value} value={opt.value}>
										{opt.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				)}
				{canRemove && (
					<Button
						variant="ghost"
						size="sm"
						className="h-7 w-7 p-0 shrink-0 ml-auto"
						onClick={() => onRemove(typeMappingIndex)}
					>
						<X size={14} />
					</Button>
				)}
			</div>

			{/* Column mapping table */}
			<table className="w-full text-sm min-w-[400px]">
				<thead>
					<tr className="bg-muted/30">
						<th className="text-left px-3 py-2 font-medium">{t('home.imports.table.source')}</th>
						<th className="text-left px-3 py-2 font-medium">{t('home.imports.table.mapsTo')}</th>
						<th className="text-left px-3 py-2 font-medium">{t('home.imports.table.sample')}</th>
					</tr>
				</thead>
				<tbody>
					{typeMapping.columns.map((col) => {
						const sampleValue = sampleRows[0]?.[col.sourceColumn] ?? ''
						return (
							<tr key={col.sourceColumn} className="border-t">
								<td className="px-3 py-2 font-mono text-xs">{col.sourceColumn}</td>
								<td className="px-3 py-2">
									<Select
										value={col.skip ? '__skip__' : col.targetField}
										onValueChange={(v) => onTargetChange(typeMappingIndex, col.sourceColumn, v)}
									>
										<SelectTrigger>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{targetOptions.map((opt) => (
												<SelectItem key={opt.value} value={opt.value}>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</td>
								<td className="px-3 py-2 text-xs text-muted-foreground truncate max-w-[150px]">
									{sampleValue}
								</td>
							</tr>
						)
					})}
				</tbody>
			</table>
		</div>
	)
}

// ── Helper ──────────────────────────────────────────────────────────────

function normalize(s: string): string {
	return s
		.toLowerCase()
		.trim()
		.replace(/[\s-]+/g, '_')
}
