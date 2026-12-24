import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import { ApiError } from '@/lib/api'
import { PILL_BUTTON } from '@/lib/pill-button'
import {
	DEFAULT_FIELD_CAP,
	TYPE_AGENT_RULE_MAX,
	TYPE_DESCRIPTION_MAX,
	type TypeRule,
	type TypeRules,
	describeType,
} from '@maskin/shared'
import { useState } from 'react'
import { toast } from 'sonner'

interface TypeOption {
	value: string
	label: string
}

interface TypeRulesEditorProps {
	workspaceId: string
	/** The workspace settings as stored. The whole object goes back with the one key changed. */
	settings: Record<string, unknown>
	type: string
	typeLabel: string
	/** Every type a link could point to, A to Z by label. */
	linkTypeOptions: TypeOption[]
	/** Admins can edit. Everyone else reads. */
	canEdit: boolean
}

const NO_PARENT = '__none__'

/** A description, a rule for agents, a limit on fields and the types this type may link to. */
export function TypeRulesEditor({
	workspaceId,
	settings,
	type,
	typeLabel,
	linkTypeOptions,
	canEdit,
}: TypeRulesEditorProps) {
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const allRules = (settings.type_rules as TypeRules | undefined) ?? {}
	const stored: TypeRule = allRules[type] ?? {}

	const [description, setDescription] = useState(describeType(type, allRules) ?? '')
	const [agentRule, setAgentRule] = useState(stored.agent_rule ?? '')
	const [fieldCap, setFieldCap] = useState(stored.field_cap ? String(stored.field_cap) : '')
	const [allowed, setAllowed] = useState<string[]>(stored.allowed_link_types ?? [])
	const [parentType, setParentType] = useState<string>(stored.parent_type ?? NO_PARENT)
	const [error, setError] = useState<string | null>(null)

	const capNumber = fieldCap.trim() === '' ? undefined : Number(fieldCap)
	const capInvalid =
		capNumber !== undefined && (!Number.isInteger(capNumber) || capNumber < 1 || capNumber > 200)

	const toggleAllowed = (value: string, on: boolean) =>
		setAllowed((prev) => (on ? [...prev, value] : prev.filter((v) => v !== value)))

	const handleSave = () => {
		if (!canEdit || capInvalid) return
		setError(null)
		const next: TypeRule = {
			...(description.trim() ? { description: description.trim() } : {}),
			...(agentRule.trim() ? { agent_rule: agentRule.trim() } : {}),
			...(capNumber !== undefined ? { field_cap: capNumber } : {}),
			...(allowed.length > 0 ? { allowed_link_types: allowed } : {}),
			...(parentType !== NO_PARENT ? { parent_type: parentType } : {}),
		}
		updateWorkspace.mutate(
			{ settings: { ...settings, type_rules: { ...allRules, [type]: next } } },
			{
				onSuccess: () => toast.success(`${typeLabel} rules saved`),
				onError: (err) =>
					setError(err instanceof ApiError ? err.message : 'Could not save the type rules.'),
			},
		)
	}

	return (
		<section className="mt-8">
			<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">Rules</h2>
			<div className="space-y-4 border-y border-border-subtle px-2 py-4">
				<div className="space-y-1.5">
					<Label htmlFor="type-description">Description</Label>
					<Textarea
						id="type-description"
						value={description}
						onChange={(e) => setDescription(e.target.value)}
						maxLength={TYPE_DESCRIPTION_MAX}
						rows={3}
						disabled={!canEdit}
						placeholder="One or two plain lines. Agents read this to pick the type."
					/>
				</div>
				<div className="space-y-1.5">
					<Label htmlFor="type-agent-rule">Rule for agents</Label>
					<Textarea
						id="type-agent-rule"
						value={agentRule}
						onChange={(e) => setAgentRule(e.target.value)}
						maxLength={TYPE_AGENT_RULE_MAX}
						rows={3}
						disabled={!canEdit}
						placeholder="Plain text agents follow when they write this type. The server does not enforce it."
					/>
				</div>
				<div className="space-y-1.5">
					<Label htmlFor="type-field-cap">Field limit</Label>
					<Input
						id="type-field-cap"
						type="number"
						inputMode="numeric"
						min={1}
						max={200}
						value={fieldCap}
						onChange={(e) => setFieldCap(e.target.value)}
						disabled={!canEdit}
						placeholder={`${DEFAULT_FIELD_CAP} (default)`}
						className="sm:w-48"
					/>
					{capInvalid && <p className="text-xs text-error">Use a whole number from 1 to 200.</p>}
					<p className="text-xs text-muted-foreground">
						A type over its limit keeps every property. It just cannot add more.
					</p>
				</div>
				<div className="space-y-1.5">
					<Label htmlFor="type-parent">Parent type</Label>
					<Select value={parentType} onValueChange={setParentType} disabled={!canEdit}>
						<SelectTrigger id="type-parent" className="sm:w-48">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={NO_PARENT}>None</SelectItem>
							{linkTypeOptions
								.filter((option) => option.value !== type)
								.map((option) => (
									<SelectItem key={option.value} value={option.value}>
										{option.label}
									</SelectItem>
								))}
						</SelectContent>
					</Select>
					<p className="text-xs text-muted-foreground">
						{typeLabel} becomes a kind of the parent. It shows the parent's properties and every
						required one stays required. A parent can only gain properties once it has children.
					</p>
				</div>
				<fieldset className="space-y-1.5">
					<legend className="settings-label block">Allowed links</legend>
					<p className="text-xs text-muted-foreground">
						{typeLabel} items can only link to the types you tick. Tick none to allow any type.
					</p>
					<ul className="grid gap-1 md:grid-cols-2">
						{linkTypeOptions.map((option) => {
							const id = `type-link-${option.value}`
							return (
								<li key={option.value} className="flex items-center gap-2">
									<Checkbox
										id={id}
										checked={allowed.includes(option.value)}
										onCheckedChange={(checked) => toggleAllowed(option.value, checked === true)}
										disabled={!canEdit}
									/>
									<Label htmlFor={id} className="text-[13px] font-normal">
										{option.label}
									</Label>
								</li>
							)
						})}
					</ul>
				</fieldset>
				{error && <p className="text-xs text-error">{error}</p>}
				<ViewerTooltip className="inline-flex shrink-0">
					<Button
						className={PILL_BUTTON}
						disabled={!canEdit || capInvalid || updateWorkspace.isPending}
						onClick={handleSave}
					>
						Save rules
					</Button>
				</ViewerTooltip>
				{!canEdit && (
					<p className="text-xs text-muted-foreground">Only owners and admins can change these.</p>
				)}
			</div>
		</section>
	)
}
