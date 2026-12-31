import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { Skills } from '@/components/agents/skills'
import { useAgentSkillAttachments } from '@/hooks/use-agent-skill-attachments'
import { useSkills } from '@/hooks/use-skills'
import type { ActorResponse } from '@/lib/api'
import { useWorkspace } from '@/lib/workspace-context'
import { useTranslation } from 'react-i18next'

export function AgentSkillsSection({ agent }: { agent: ActorResponse }) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const { data: attachments } = useAgentSkillAttachments(agent.id)
	const { data: personalSkills } = useSkills(agent.id, workspaceId)

	const workspaceCount = attachments?.length ?? 0
	const personalCount = personalSkills?.length ?? 0
	const total = workspaceCount + personalCount

	return (
		<section aria-labelledby="agent-skills-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading
				id="agent-skills-heading"
				title={t('agentSkills.title')}
				quiet
				note={
					<span
						className="shrink-0 text-[13px] tabular-nums text-muted-foreground"
						aria-label={t('agentSkills.attached', { count: total })}
					>
						· {total}
					</span>
				}
			/>
			<div className="border-t border-border pt-3">
				<Skills actorId={agent.id} attachedFirst />
			</div>
		</section>
	)
}
