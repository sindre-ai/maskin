/**
 * Every place the server writes an object row, and how an agent's write reaches the object write
 * check (lib/object-write-check.ts) there. The guard test (__tests__/object-write-paths.test.ts)
 * scans apps/dev/src for inserts, updates and deletes on the objects table and fails
 * when a place is missing here, when one listed here is gone, or when a place that says it calls
 * the check does not.
 *
 * A new writer must be added here with its reason. If an agent can reach it with its own key and
 * it changes, archives or deletes an object (or edits one another actor created), it calls
 * holdAgentObjectWrite before its transaction.
 *
 * Keys are "file under apps/dev/src :: insert|update|delete". The entries under a key are the
 * places in that file, in source order.
 *
 * - checked: the file calls holdAgentObjectWrite before the write.
 * - checked_by_caller: the write is shared; the note names the callers, and the callers table
 *   below is guarded the same way.
 * - exempt: not an agent writing with its own key, or not one of the four checked kinds.
 */
export type ObjectWritePath =
	| { via: 'checked'; note: string }
	| { via: 'checked_by_caller'; note: string }
	| { via: 'exempt'; note: string }

const create = (note = 'Creates a new object. Creating is not checked.'): ObjectWritePath => ({
	via: 'exempt',
	note,
})
const platform = (note: string): ObjectWritePath => ({ via: 'exempt', note })

export const OBJECT_WRITE_PATHS: Record<string, ObjectWritePath[]> = {
	'handlers/publish-due-posts.ts :: update': [
		platform(
			'Scheduled handler that stamps the attempt on a due post before it ships. Not an agent API call.',
		),
		platform(
			'Same handler, stamps the posted time and link after the send went through its own gate. Not an agent API call.',
		),
	],
	'lib/held-sends/senders/linkedin.ts :: update': [
		platform(
			'Records the result of a held LinkedIn send once a person released it. The send had its own check.',
		),
	],
	'lib/integrations/providers/google-meet/mcp-server.ts :: update': [
		platform(
			'A Google Meet tool call that stores the space name on a meeting object. An integration tool call, decided by the tool call check, and it only adds one metadata key.',
		),
	],
	'lib/integrations/providers/google-meet/meeting-metadata.ts :: update': [
		platform('Server sync of Google Meet recording data onto a meeting object. Not an agent call.'),
	],
	'lib/integrations/providers/google-meet/synth-event.ts :: insert': [create()],
	'lib/mandates/lessons.ts :: insert': [
		create(
			'A person tapping Save as knowledge on a lesson card creates one draft knowledge page. Creating is not checked.',
		),
	],
	'lib/integrations/providers/google-search-console/index-status.ts :: insert': [
		create('Server sync creates an index-status object.'),
	],
	'lib/integrations/providers/google-search-console/index-status.ts :: update': [
		platform('Server sync of Search Console index status. Not an agent call.'),
		platform('Server sync of Search Console index status, the second pass. Not an agent call.'),
	],
	'lib/integrations/providers/google-search-console/search-demand.ts :: update': [
		platform('Server sync of Search Console demand data. Not an agent call.'),
	],
	'lib/integrations/providers/google-search-console/sync.ts :: insert': [
		create('Server sync creates a Search Console object.'),
	],
	'lib/integrations/providers/google-search-console/sync.ts :: update': [
		platform('Server sync of Search Console data. Not an agent call.'),
		platform('Server records a failed property sync. Not an agent call.'),
	],
	'lib/integrations/providers/skjald/meeting-sync.ts :: insert': [
		create('Server sync creates a meeting from Skjald.'),
	],
	'lib/integrations/providers/skjald/meeting-sync.ts :: update': [
		platform('Server sync of a meeting from Skjald. Not an agent call.'),
	],
	'lib/integrations/providers/slack/interactive.ts :: update': [
		platform('A person pressing the status button in Slack. A person is not checked.'),
		platform('A person changing the driver in Slack. A person is not checked.'),
	],
	'lib/next-steps.ts :: insert': [
		create('Schedules a next step: creates the agent’s own new task.'),
	],
	'lib/next-steps.ts :: update': [
		platform(
			'Moves the task this same call just created from backlog to todo. Own new work is not checked.',
		),
	],
	'lib/object-update.ts :: update': [
		{
			via: 'checked_by_caller',
			note: 'The shared write behind PATCH /objects/{id}. The route checks an agent before it opens the transaction; the other callers are listed in OBJECT_UPDATE_CALLERS.',
		},
	],
	'lib/pilot-hold.ts :: insert': [
		create('Creates the anchor object for a held pilot send.'),
		create('Creates the one task kept per agent for held calls from a tool outside Maskin.'),
	],
	'lib/send-closure.ts :: update': [
		platform(
			'Closes a job after a person-approved send. An agent’s own close goes through the outcome check.',
		),
	],
	'lib/workspace-purge.ts :: delete': [
		platform('Workspace deletion in batches, started by a workspace owner. Not an agent call.'),
		platform('Workspace deletion, the final sweep. Not an agent call.'),
	],
	'routes/actors.ts :: update': [
		platform(
			'Deleting an agent clears its driver on objects. An agent delete needs a person’s yes first. Not an object edit.',
		),
		platform('Deleting an agent hands its created objects to the deleter. Not an object edit.'),
	],
	'routes/graph.ts :: insert': [create('Creates the nodes of a graph.')],
	'routes/installed-loops.ts :: delete': [
		{
			via: 'checked',
			note: 'Uninstalling a flow deletes its flow object. An agent’s uninstall is checked as a delete before the transaction.',
		},
	],
	'routes/installed-loops.ts :: update': [
		platform(
			'Uninstall clears the driver of objects of the agents it removes. Part of the checked uninstall.',
		),
		platform(
			'Uninstall hands the created objects of removed agents on. Part of the checked uninstall.',
		),
	],
	'routes/marketplace-loops.ts :: update': [
		platform(
			'Removing a marketplace item clears its agent’s driver on objects. Not an object edit.',
		),
		platform(
			'Removing a marketplace item hands its agent’s created objects on. Not an object edit.',
		),
	],
	'routes/objects.ts :: delete': [
		platform('Migrate type, delete mode. Human workspace admins and owners only.'),
		{
			via: 'checked',
			note: 'DELETE /objects/{id}. An agent’s delete is checked before the transaction.',
		},
	],
	'routes/objects.ts :: insert': [create('POST /objects.')],
	'routes/objects.ts :: update': [
		platform('Verify stamp. Human only.'),
		platform('Undo of a write. Human workspace admins and owners only.'),
		platform('Migrate type. Human workspace admins and owners only.'),
		{
			via: 'checked',
			note: 'Bulk update. Each item of an agent’s bulk update is checked the same way as a single update, before the transaction.',
		},
	],
	'routes/public-bet-strategist.ts :: insert': [create('The public landing page creates a bet.')],
	'routes/public-landing-events.ts :: insert': [
		create('The public landing page creates an event object.'),
	],
	'routes/rehearsal.ts :: update': [
		platform('The rehearsal switch. A person’s setting; the route refuses an agent.'),
	],
	'routes/trash.ts :: insert': [
		create(
			'Restoring a deleted object puts it back, which is a create. The delete was the checked step.',
		),
	],
	'routes/trash.ts :: update': [
		platform('Restoring a deleted trigger puts its id back on the flows it was pruned from.'),
	],
	'routes/triggers.ts :: update': [
		platform(
			'Deleting a trigger prunes its id from the flows that list it. A trigger change, not an object edit.',
		),
	],
	'services/agent-onboarding-checklist.ts :: insert': [
		create('Creating a new agent creates its startup checklist.'),
	],
	'services/agent-onboarding-checklist.ts :: update': [
		platform('Moves the new checklist tasks from backlog to todo. Platform, on agent creation.'),
	],
	'services/driver-wake.ts :: update': [
		platform('Stamps the live session on the object a driver was woken for. Not an agent call.'),
	],
	'services/import-processor.ts :: insert': [create('A person-run import creates objects.')],
	'services/import-processor.ts :: update': [
		platform('A person-run import updates matched objects.'),
	],
	'services/loop-checklist-provisioning.ts :: insert': [
		create('Installing a flow with a checklist creates its tasks.'),
	],
	'services/loop-checklist-provisioning.ts :: update': [
		platform('Moves the new checklist tasks of an installed flow from backlog to todo.'),
	],
	'services/loop-install.ts :: insert': [create('Installing a flow creates its flow object.')],
	'services/loop-install.ts :: update': [
		platform(
			'Installing a flow links it in place to a hand-made one of the same name. Only metadata, never a status. Install is its own capability.',
		),
	],
	'services/loop-version-pusher.ts :: update': [
		platform('Hourly marketplace update of an installed flow, first write. Not an agent call.'),
		platform('Hourly marketplace update, second write. Not an agent call.'),
		platform('Hourly marketplace update, third write. Not an agent call.'),
		platform('Hourly marketplace update, fourth write. Not an agent call.'),
		platform('Hourly marketplace update, fifth write. Not an agent call.'),
	],
	'services/loop-views-provisioning.ts :: update': [
		platform(
			'Syncs the view tabs of an installed flow on install and update. set_loop_view from an agent goes through PATCH /objects/{id}, which is checked.',
		),
	],
	'services/move-targets-to-objects.ts :: insert': [
		create('One-off move of targets into objects, first insert.'),
		create('One-off move of targets into objects, second insert.'),
	],
	'services/next-step-sweep.ts :: update': [
		platform('Stamps the live session on the object a woken next step belongs to.'),
		platform('Same sweep for a batch of objects.'),
	],
	'services/session-manager.ts :: update': [
		platform('Clears the active session mark on objects when a session ends.'),
	],
	'services/stage-tasks.ts :: insert': [create('A flow stage creates its tasks.')],
	'services/task-session-restart.ts :: update': [
		platform('Stamps the restarted session on the task as its live one.'),
		platform(
			'Moves a task that used up its session restarts from in_progress to blocked. Blocked is not on the short list.',
		),
	],
	'services/trigger-runner.ts :: update': [
		platform('Marks the object a trigger started a session for with that session.'),
		platform('Marks the objects a batched trigger started a session for with that session.'),
	],
	'services/workspace-bootstrap.ts :: insert': [
		create('A new workspace gets its starter objects.'),
		create('A new workspace gets its starter objects, second set.'),
	],
}

/**
 * Who calls applyObjectUpdate (lib/object-update.ts), the write behind PATCH /objects/{id}. A
 * caller that passes an agent's actorType gets the outcome check inside; the object write check
 * runs in the route, so a caller outside the route has to be one of these.
 */
export const OBJECT_UPDATE_CALLERS: Record<string, { via: 'checked' | 'exempt'; note: string }> = {
	'routes/objects.ts': {
		via: 'checked',
		note: 'PATCH /objects/{id}. Calls holdAgentObjectWrite before the transaction.',
	},
	'lib/status-actions.ts': {
		via: 'exempt',
		note: 'A person tapping a status on a card or in Slack. A person is not checked.',
	},
	'lib/held-sends/senders/linkedin.ts': {
		via: 'exempt',
		note: 'Records the result of a held send after a person released it.',
	},
	'handlers/publish-due-posts.ts': {
		via: 'exempt',
		note: 'Scheduled handler that publishes due posts. Not an agent API call.',
	},
	'handlers/posthog-signup-sync.ts': {
		via: 'exempt',
		note: 'Scheduled handler that syncs sign-ups. Not an agent API call.',
	},
}
