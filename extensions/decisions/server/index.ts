import type { ModuleDefinition } from '@maskin/module-sdk'
import {
	DECISIONS_DEFAULT_SETTINGS,
	DECISION_DISPLAY_NAME,
	DECISION_FIELDS,
	DECISION_STATUSES,
	DECISION_TYPE,
	MODULE_ID,
	MODULE_NAME,
} from '../shared.js'

const decisionsExtension: ModuleDefinition = {
	id: MODULE_ID,
	name: MODULE_NAME,
	version: '0.1.0',
	objectTypes: [
		{
			type: DECISION_TYPE,
			label: DECISION_DISPLAY_NAME,
			icon: 'scale',
			defaultStatuses: DECISION_STATUSES,
			defaultFields: DECISION_FIELDS,
		},
	],
	defaultSettings: DECISIONS_DEFAULT_SETTINGS,
}

export default decisionsExtension
