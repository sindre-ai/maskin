import { useBillingUsage } from '@/hooks/use-billing'
import { useLoops } from '@/hooks/use-loops'
import { type FlowLimitState, flowLimitState } from '@maskin/shared'

const UNLIMITED: FlowLimitState = { cap: null, blocked: false, warn: false }

/**
 * Where the workspace stands against its plan's flow cap (FLOW_CAPS in @maskin/shared).
 * The server enforces the cap; this only drives the warning and the disabled state.
 * Stays unlimited until both the plan and the flow list have loaded, so nothing is
 * blocked on a guess.
 */
export function useFlowLimit(workspaceId: string): FlowLimitState & { used: number } {
	const usage = useBillingUsage(workspaceId)
	const loops = useLoops(workspaceId)
	if (!usage.data || !loops.data) return { ...UNLIMITED, used: 0 }
	const used = loops.data.filter((l) => l.status !== 'archived').length
	return { ...flowLimitState(usage.data.plan, used), used }
}
