import { type StalledWorkSettings, stalledWorkSettingsSchema } from '@maskin/shared'
import { StalledWorkSweep } from '../stalled-work'
import type { TriggerHandler } from './types'

/**
 * The stalled-work sweep for this trigger's workspace, so it shows in the trigger list with its
 * schedule and last run. The lanes, caps and killswitch are the ones in services/stalled-work.ts.
 * The server's own 30 minute timer skips a workspace that has an enabled trigger with this handler.
 */
export const stalledWork: TriggerHandler<StalledWorkSettings> = {
	name: 'stalled_work',
	settings: stalledWorkSettingsSchema,
	async run({ db, trigger }) {
		const started = await new StalledWorkSweep(db).sweep(new Date(), {
			workspaceId: trigger.workspaceId,
		})
		return { summary: { started } }
	},
}
