import { useAgentSkillAttachments } from '@/hooks/use-agent-skill-attachments'
import { useExtensions } from '@/hooks/use-extensions'
import { useAgentAccess } from '@/hooks/use-integrations'
import { useSkills } from '@/hooks/use-skills'
import { describeSetupLine } from '@/lib/agent-detail'
import type { ActorResponse } from '@/lib/api'
import { allowedToolNames } from '@/lib/extension-grants'
import { useWorkspace } from '@/lib/workspace-context'

export type SetupSection = 'prompt' | 'skills' | 'tools'

/**
 * The muted line under the agent's name: "7 skills · 8 tools · Prompt". Each part opens Setup at
 * that section. The counts come from requests the Setup tab already makes and arrive after first
 * paint; until they do (or if they fail) the line reads "Skills · Tools · Prompt" without numbers.
 * Skills are the workspace skills attached plus the agent's own. Tools are the Maskin server, the
 * custom tool servers and integrations in Access, and the extensions the agent can call.
 */
export function AgentSetupLine({
	agent,
	onOpen,
}: {
	agent: ActorResponse
	onOpen: (section: SetupSection) => void
}) {
	const { workspaceId } = useWorkspace()
	const { data: attached } = useAgentSkillAttachments(agent.id)
	const { data: own } = useSkills(agent.id, workspaceId)
	const { data: access } = useAgentAccess(workspaceId, agent.id)
	const { data: extensions } = useExtensions(workspaceId)

	const skills = attached && own ? attached.length + own.length : undefined
	const tools =
		access && extensions
			? 1 +
				access.integrations.length +
				extensions.filter((ext) => allowedToolNames(ext, agent.id).length > 0).length
			: undefined
	const line = describeSetupLine({ skills, tools })

	const part = (section: SetupSection, label: string) => (
		<button
			type="button"
			onClick={() => onOpen(section)}
			className="rounded-sm hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			{label}
		</button>
	)

	return (
		<p
			data-testid="agent-setup-line"
			className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground"
		>
			{part('skills', line.skills)}
			<span aria-hidden>·</span>
			{part('tools', line.tools)}
			<span aria-hidden>·</span>
			{part('prompt', line.prompt)}
		</p>
	)
}
