import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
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
import { Skeleton } from '@/components/ui/skeleton'
import { useCanWrite } from '@/hooks/use-can-write'
import { useActivityToday, useCancelWaitingCall, useSetAgentLimits } from '@/hooks/use-mandates'
import type { ActivityTodayView, AgentLimitsBody } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { useWorkspace } from '@/lib/workspace-context'
import { useState } from 'react'
import { toast } from 'sonner'

/** The choices the server accepts. Anything else is refused there, so the page offers only these. */
const SEND_CAPS = [10, 20, 50] as const
const SPEND_CAPS = [500, 2000, 'none'] as const
const WINDOWS = [1, 5, 15] as const

/** Used when a person left a field at its default: what the server applies. */
const DEFAULT_VALUE = 'default'

const plain = (text: string) => text.replace(/_/g, ' ')

/** "7 of 20" or "7 today" when nothing caps it. */
function countText(used: number, limit: number | null): string {
	return limit === null ? `${used} today` : `${used} of ${limit}`
}

function spendText(spend: ActivityTodayView['spend']): string {
	return spend.limit_kr === null
		? `${spend.used_kr} kr today`
		: `${spend.used_kr} of ${spend.limit_kr} kr`
}

const minutes = (n: number) => `${n} ${n === 1 ? 'minute' : 'minutes'}`

const spendLabel = (v: (typeof SPEND_CAPS)[number]) => (v === 'none' ? 'No cap' : `${v} kr a day`)

/** What a person typed into the select: "default" puts the field back, a number picks it. */
function fromSelect<T extends number | 'none'>(value: string): T | null {
	if (value === DEFAULT_VALUE) return null
	return (value === 'none' ? 'none' : Number(value)) as T
}

function LimitsDialog({
	open,
	onOpenChange,
	data,
	workspaceId,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	data: ActivityTodayView
	workspaceId: string
}) {
	const save = useSetAgentLimits(workspaceId, data.agent_id)
	const [sendCap, setSendCap] = useState(String(data.set.send_cap ?? DEFAULT_VALUE))
	const [spendCap, setSpendCap] = useState(String(data.set.spend_cap ?? DEFAULT_VALUE))
	const [window, setWindow] = useState(String(data.set.cancel_window_minutes ?? DEFAULT_VALUE))

	const submit = () => {
		const body: AgentLimitsBody = {
			send_cap: fromSelect<10 | 20 | 50>(sendCap),
			spend_cap: fromSelect<500 | 2000 | 'none'>(spendCap),
			cancel_window_minutes: fromSelect<1 | 5 | 15>(window),
		}
		save.mutate(body, {
			onSuccess: () => {
				toast.success('Limits saved.')
				onOpenChange(false)
			},
			onError: () => toast.error('Could not save the limits. Nothing changed.'),
		})
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent className="sm:max-w-md">
				<ResponsiveDialogHeader className="text-left">
					<ResponsiveDialogTitle>Limits</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>
						How much this agent may send and spend in a day, and how long a call waits before it
						goes out.
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>
				<div className="flex flex-col gap-4 py-2">
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="limit-send-cap">Sends a day</Label>
						<Select value={sendCap} onValueChange={setSendCap}>
							<SelectTrigger id="limit-send-cap">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={DEFAULT_VALUE}>Workspace default</SelectItem>
								{SEND_CAPS.map((n) => (
									<SelectItem key={n} value={String(n)}>
										{n} a day
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="limit-spend-cap">Spend a day</Label>
						<Select value={spendCap} onValueChange={setSpendCap}>
							<SelectTrigger id="limit-spend-cap">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={DEFAULT_VALUE}>Workspace default</SelectItem>
								{SPEND_CAPS.map((v) => (
									<SelectItem key={v} value={String(v)}>
										{spendLabel(v)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="limit-window">Time to cancel</Label>
						<Select value={window} onValueChange={setWindow}>
							<SelectTrigger id="limit-window">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={DEFAULT_VALUE}>Workspace default</SelectItem>
								{WINDOWS.map((n) => (
									<SelectItem key={n} value={String(n)}>
										{minutes(n)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<p className="text-xs text-muted-foreground">
						A call that already waits keeps its time. The new time applies to the next one.
					</p>
				</div>
				<ResponsiveDialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button onClick={submit} disabled={save.isPending}>
						{save.isPending ? 'Saving…' : 'Save limits'}
					</Button>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

/**
 * What one agent did today against its caps, the calls that wait with a Cancel, and one dialog to
 * pick the limits (task "Cap sends and spend, pause on bursts", part c). Ids, kinds and counts
 * only: the server never sends message text or arguments. Read once, behind the agent-activity
 * flag, by the Access section.
 */
export function AgentActivityToday({ agentId }: { agentId: string }) {
	const { workspace, workspaceId } = useWorkspace()
	const query = useActivityToday(workspaceId, agentId)
	const cancel = useCancelWaitingCall(workspaceId, agentId)
	const canWrite = useCanWrite()
	const [open, setOpen] = useState(false)
	const me = getStoredActor()
	// The same rule as the route: a person who is admin or owner picks the limits.
	const canSetLimits =
		canWrite && me?.type === 'human' && (workspace.role === 'owner' || workspace.role === 'admin')

	let body: React.ReactNode
	if (query.isLoading) {
		body = (
			<div className="space-y-2" aria-busy="true" aria-label="Loading activity">
				<Skeleton className="h-5 w-40" />
				<Skeleton className="h-5 w-56" />
			</div>
		)
	} else if (query.error || !query.data) {
		body = (
			<div role="alert" className="flex flex-col items-start gap-2">
				<p className="text-sm text-muted-foreground">Couldn't load today's activity.</p>
				<Button variant="outline" size="sm" onClick={() => void query.refetch()}>
					Try again
				</Button>
			</div>
		)
	} else {
		const data = query.data
		const quiet = data.counts.length === 0 && data.waiting.length === 0 && data.spend.used_kr === 0
		body = (
			<>
				{data.paused && (
					<p className="text-sm font-medium text-foreground">
						Paused. Nothing goes out until it is resumed.
					</p>
				)}
				{quiet ? (
					<p className="text-sm text-muted-foreground">Nothing sent or spent today.</p>
				) : (
					<ul className="divide-y divide-border" aria-label="Counted today">
						{data.counts.map((c) => (
							<li
								key={`${c.capability}:${c.tag}`}
								className="flex items-center justify-between gap-2 py-2"
							>
								<span className="text-sm text-foreground">
									{plain(c.capability)} ({plain(c.tag)})
								</span>
								<span className="text-sm tabular-nums text-muted-foreground">
									{countText(c.used, c.limit)}
								</span>
							</li>
						))}
						<li className="flex items-center justify-between gap-2 py-2">
							<span className="text-sm text-foreground">Spend</span>
							<span className="text-sm tabular-nums text-muted-foreground">
								{spendText(data.spend)}
							</span>
						</li>
					</ul>
				)}
				{data.waiting.length > 0 && (
					<div className="flex flex-col gap-1">
						<p className="settings-label pt-1">Waiting to go out</p>
						<ul className="divide-y divide-border" aria-label="Waiting to go out">
							{data.waiting.map((w) => (
								<li key={w.id} className="flex flex-wrap items-center gap-2 py-2">
									<div className="min-w-0 flex-1 basis-40">
										<p className="truncate text-sm font-medium text-foreground">
											{plain(w.tool_name ?? w.kind)}
										</p>
										<p className="text-xs text-muted-foreground">{w.status_line}</p>
									</div>
									{w.cancel && (
										<ViewerTooltip>
											<Button
												variant="outline"
												size="sm"
												disabled={!canWrite || (cancel.isPending && cancel.variables === w.id)}
												onClick={() =>
													cancel.mutate(w.id, {
														onSuccess: () => toast.success('Cancelled.'),
														onError: () => toast.error('Could not cancel. Try again.'),
													})
												}
											>
												Cancel
											</Button>
										</ViewerTooltip>
									)}
								</li>
							))}
						</ul>
					</div>
				)}
				<p className="text-xs text-muted-foreground">
					A call waits {minutes(data.cancel_window_minutes)} before it goes out.
				</p>
				{canSetLimits && (
					<div>
						<Button variant="outline" size="sm" onClick={() => setOpen(true)}>
							Limits
						</Button>
						{open && (
							<LimitsDialog
								open={open}
								onOpenChange={setOpen}
								data={data}
								workspaceId={workspaceId}
							/>
						)}
					</div>
				)}
			</>
		)
	}

	return (
		<section aria-labelledby="agent-activity-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading id="agent-activity-heading" title="Activity today" quiet />
			<div className="flex flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3">
				{body}
			</div>
		</section>
	)
}
