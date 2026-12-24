import { DeleteAccountDialog } from '@/components/profile/delete-account-dialog'
import { DeleteWorkspaceDialog } from '@/components/settings/delete-workspace-dialog'
import { LanguageSelect } from '@/components/settings/language-select'
import { SettingsLinkRow } from '@/components/settings/settings-link-row'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useUpdateActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useNotificationPreferences,
	useUpdateNotificationPreferences,
} from '@/hooks/use-notification-preferences'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { type Theme, useTheme } from '@/lib/theme'
import { browserTimezone, timezoneOptions } from '@/lib/timezones'
import { useWorkspace } from '@/lib/workspace-context'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import { createFileRoute } from '@tanstack/react-router'
import { ChevronRight, Monitor, Moon, Sun } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export const Route = createFileRoute('/_authed/$workspaceId/settings/')({
	component: GeneralPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function GeneralPage() {
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const [name, setName] = useState(workspace.name)

	const handleSave = () => {
		if (canWrite && name !== workspace.name) {
			updateWorkspace.mutate(
				{ name },
				{
					onSuccess: () => toast.success('Workspace name saved'),
					onError: () => toast.error('Failed to save the workspace name'),
				},
			)
		}
	}

	return (
		<div className="max-w-[760px]">
			<SettingsSection title="Workspace">
				<SettingsRow title="Workspace name">
					<ViewerTooltip className="flex">
						<Input
							type="text"
							value={name}
							onChange={(e) => setName(e.target.value)}
							aria-label="Workspace name"
							placeholder={canWrite ? undefined : VIEWER_READ_ONLY_MESSAGE}
							disabled={!canWrite}
							className="w-full rounded-full bg-secondary lg:w-72"
						/>
					</ViewerTooltip>
				</SettingsRow>
				<SettingsRow title="Save name">
					<ViewerTooltip>
						<Button
							variant="ghost"
							onClick={handleSave}
							disabled={name === workspace.name || updateWorkspace.isPending || !canWrite}
						>
							Save
						</Button>
					</ViewerTooltip>
				</SettingsRow>
			</SettingsSection>

			<DefaultWorkspaceSection />
			{getStoredActor()?.type === 'human' && <LanguageSection />}
			{getStoredActor()?.type === 'human' && <TimezoneSection />}
			<ThemePicker />
			<PrivacySection />
			<WorkspaceToolsSection />
			{getStoredActor()?.type === 'human' && <DevicesSection />}

			{getStoredActor()?.type === 'human' && (
				<DangerSection
					canDeleteWorkspace={
						workspace.billingOwnerId !== null && workspace.billingOwnerId === getStoredActor()?.id
					}
				/>
			)}
		</div>
	)
}

/** A titled block of hairline-separated rows (mockup v11 Settings). */
function SettingsSection({
	title,
	intro,
	children,
}: {
	title: string
	intro?: string
	children: React.ReactNode
}) {
	return (
		<section className="mb-8">
			<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">{title}</h2>
			{intro ? (
				<p className="mb-2 max-w-prose px-2 text-[13px] text-muted-foreground">{intro}</p>
			) : null}
			<div className="divide-y divide-border-subtle border-y border-border-subtle">{children}</div>
		</section>
	)
}

/** One row: title and optional description on the left, the control on the right.
 *  Below lg the settings nav leaves the content column about 224px wide at 768, so the
 *  row stacks and the control takes the full width. */
function SettingsRow({
	title,
	description,
	children,
}: {
	title: string
	description?: string
	children?: React.ReactNode
}) {
	return (
		<div className="flex flex-col gap-3 px-2 py-3.5 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
			<div className="min-w-0">
				<span className="block text-[15px] font-medium leading-tight">{title}</span>
				{description ? (
					<span className="block text-[13px] text-muted-foreground">{description}</span>
				) : null}
			</div>
			{children ? <div className="shrink-0">{children}</div> : null}
		</div>
	)
}

function WorkspaceToolsSection() {
	const { workspaceId } = useWorkspace()
	return (
		<SettingsSection title="Workspace tools">
			<SettingsLinkRow
				title="Triggers"
				description="Every trigger, including ones not tied to a flow"
				to="/$workspaceId/triggers"
				params={{ workspaceId }}
			/>
		</SettingsSection>
	)
}

function DevicesSection() {
	return (
		<SettingsSection title="Devices">
			<SettingsLinkRow
				title="Sign in a device"
				description="Apple TV, Mac or a maskin://connect link"
				to="/tv"
				search={{ code: '' }}
			/>
		</SettingsSection>
	)
}

function DangerSection({ canDeleteWorkspace }: { canDeleteWorkspace: boolean }) {
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const [open, setOpen] = useState(false)
	const [accountOpen, setAccountOpen] = useState(false)

	return (
		<SettingsSection title="Danger zone">
			{canDeleteWorkspace && (
				<>
					<ViewerTooltip className="flex w-full">
						<button
							type="button"
							disabled={!canWrite}
							onClick={() => setOpen(true)}
							className="flex w-full items-center justify-between px-2 py-3.5 text-left text-[15px] font-medium leading-tight text-destructive disabled:opacity-50"
						>
							Delete workspace
							<ChevronRight size={18} aria-hidden className="text-muted-foreground" />
						</button>
					</ViewerTooltip>
					<DeleteWorkspaceDialog
						workspaceId={workspaceId}
						workspaceName={workspace.name}
						open={open}
						onOpenChange={setOpen}
					/>
				</>
			)}
			<button
				type="button"
				onClick={() => setAccountOpen(true)}
				className="flex w-full items-center justify-between px-2 py-3.5 text-left text-[15px] font-medium leading-tight text-destructive"
			>
				Delete account
				<ChevronRight size={18} aria-hidden className="text-muted-foreground" />
			</button>
			{accountOpen && <DeleteAccountDialog open={accountOpen} onOpenChange={setAccountOpen} />}
		</SettingsSection>
	)
}

function LanguageSection() {
	const { t } = useTranslation()
	return (
		<SettingsSection title={t('settings.language.title')}>
			<SettingsRow
				title={t('shared:language.label')}
				description={t('shared:language.description', {
					deviceKind: t('settings.language.deviceKind'),
				})}
			>
				<LanguageSelect />
			</SettingsRow>
		</SettingsSection>
	)
}

function DefaultWorkspaceSection() {
	const { workspace, workspaceId } = useWorkspace()
	const updateActor = useUpdateActor()
	const actorId = getStoredActor()?.id

	const handleChange = (checked: boolean) => {
		if (!actorId) return
		updateActor.mutate(
			{ id: actorId, data: { default_workspace_id: checked ? workspaceId : null } },
			{
				onSuccess: () =>
					toast.success(checked ? 'Default workspace updated' : 'Default workspace cleared'),
				onError: () => toast.error('Failed to update your default workspace'),
			},
		)
	}

	return (
		<SettingsSection title="Default workspace">
			<SettingsRow
				title="Make this my default workspace"
				description="Your agents and connected tools treat it as the workspace to use when you don't name one. Only one workspace can be your default; picking another replaces it."
			>
				<Switch
					checked={workspace.isDefault}
					disabled={!actorId || updateActor.isPending}
					onCheckedChange={(checked) => handleChange(!!checked)}
					aria-label="Make this my default workspace"
				/>
			</SettingsRow>
		</SettingsSection>
	)
}

/**
 * The person's own timezone, stored with their notification preferences. Agents give times in it.
 * The first time Settings opens with none saved, this browser's zone is saved for them. Saving a
 * zone is what arms the daily briefing push, so that save also leaves the briefing switch off: a
 * person who never chose a zone must not start getting a morning push because they opened Settings.
 */
function TimezoneSection() {
	const prefs = useNotificationPreferences()
	const { mutate, isPending } = useUpdateNotificationPreferences()
	const saved = prefs.data?.timezone ?? null
	const loaded = prefs.isSuccess
	const prefilled = useRef(false)

	useEffect(() => {
		if (!loaded || saved !== null || prefilled.current) return
		prefilled.current = true
		const zone = browserTimezone()
		if (zone) mutate({ timezone: zone, briefing_enabled: false })
	}, [loaded, saved, mutate])

	const value = saved ?? browserTimezone()
	const options = useMemo(() => timezoneOptions(value), [value])

	return (
		<SettingsSection title="Timezone">
			<SettingsRow
				title="Your timezone"
				description="Agents give you times in this zone, like 'in 15 minutes' or 'at 16:30'."
			>
				<Select
					value={value ?? undefined}
					onValueChange={(next) =>
						mutate(
							{ timezone: next },
							{
								onSuccess: () => toast.success('Timezone saved'),
								onError: () => toast.error('Failed to save your timezone'),
							},
						)
					}
					disabled={!loaded || isPending}
				>
					<SelectTrigger aria-label="Your timezone" className="w-full lg:w-72">
						<SelectValue placeholder="Choose a timezone" />
					</SelectTrigger>
					<SelectContent>
						{options.map((zone) => (
							<SelectItem key={zone} value={zone}>
								{zone}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</SettingsRow>
		</SettingsSection>
	)
}

interface PrivacySettings {
	share_usage: boolean
	anonymize_workspace: boolean
}

function readPrivacySettings(settings: Record<string, unknown>): PrivacySettings {
	const raw = (settings.privacy ?? {}) as Partial<PrivacySettings>
	return {
		share_usage: raw.share_usage ?? true,
		anonymize_workspace: raw.anonymize_workspace ?? false,
	}
}

function PrivacySection() {
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const settings = workspace.settings as Record<string, unknown>
	const privacy = readPrivacySettings(settings)

	const persist = (next: PrivacySettings) => {
		if (!canWrite) return
		updateWorkspace.mutate(
			{ settings: { ...settings, privacy: next } },
			{ onError: () => toast.error('Failed to update privacy settings') },
		)
	}

	return (
		<SettingsSection
			title="Privacy and data"
			intro="Helps the Maskin team see how Maskin is used. The content of your work is never included."
		>
			<SettingsRow
				title="Share product usage with Maskin"
				description="Shares which features you use and how many agent runs happen, with your name and email unless Anonymize is on. The Maskin team sees it. It never includes the content of your work."
			>
				<ViewerTooltip>
					<Switch
						checked={privacy.share_usage}
						disabled={!canWrite}
						onCheckedChange={(checked) => persist({ ...privacy, share_usage: !!checked })}
						aria-label="Share product usage with Maskin"
					/>
				</ViewerTooltip>
			</SettingsRow>
			<SettingsRow
				title="Anonymize this workspace"
				description="Leaves your name and email out of usage data."
			>
				<ViewerTooltip>
					<Switch
						checked={privacy.anonymize_workspace}
						disabled={!canWrite}
						onCheckedChange={(checked) => persist({ ...privacy, anonymize_workspace: !!checked })}
						aria-label="Anonymize this workspace"
					/>
				</ViewerTooltip>
			</SettingsRow>
		</SettingsSection>
	)
}

const themeOptions: { value: Theme; label: string; icon: typeof Sun }[] = [
	{ value: 'light', label: 'Light', icon: Sun },
	{ value: 'dark', label: 'Dark', icon: Moon },
	{ value: 'system', label: 'System', icon: Monitor },
]

function ThemePicker() {
	const { theme, setTheme } = useTheme()

	return (
		<SettingsSection title="Appearance">
			<SettingsRow title="Theme" description="Light, Dark, or System (follows your device).">
				<div className="flex w-full gap-1 rounded-full bg-secondary p-1 lg:inline-flex lg:w-auto">
					{themeOptions.map((option) => {
						const Icon = option.icon
						const isActive = theme === option.value
						return (
							<button
								key={option.value}
								type="button"
								onClick={() => setTheme(option.value)}
								className={cn(
									'flex flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] lg:px-4 font-semibold transition-colors lg:flex-none',
									isActive
										? 'bg-primary text-primary-foreground'
										: 'text-muted-foreground hover:text-foreground',
								)}
							>
								<Icon size={14} className="hidden lg:block" />
								{option.label}
							</button>
						)
					})}
				</div>
			</SettingsRow>
		</SettingsSection>
	)
}
