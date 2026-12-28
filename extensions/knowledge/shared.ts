import type { FieldDefinition, ModuleDefaultSettings } from '@maskin/module-sdk'

/** Module ID — shared between server and web definitions to ensure consistency */
export const MODULE_ID = 'knowledge' as const
export const MODULE_NAME = 'Knowledge'

export const KNOWLEDGE_STATUSES = ['draft', 'validated', 'deprecated']
export const KNOWLEDGE_RELATIONSHIP_TYPES = ['supersedes', 'contradicts', 'about']
export const KNOWLEDGE_DISPLAY_NAME = 'Knowledge'

export const KNOWLEDGE_DOC_TYPES = [
	'topic_page',
	'playbook',
	'operational',
	'profile',
	'changelog',
	'reference',
	'note',
	'decision_record',
]

/**
 * The categories a knowledge page may carry: the dimensions of the strategic-context skill, then
 * the "How we ..." operating pages. One list, one place to change it. Optional on a page: only a
 * value outside this list is refused, an empty category is not.
 */
export const KNOWLEDGE_CATEGORIES = [
	'People',
	'Accountabilities',
	'Department',
	'Company',
	'Organization',
	'Product',
	'Customers',
	'Competitors',
	'Market',
	'Current work',
	'Brand',
	'Systems',
	'Constraints',
	'Ways of working',
	'How we sell',
	'How we market',
	'How we grow',
	'How we develop',
	'How we activate',
	'How we raise',
]

export const KNOWLEDGE_FIELDS: FieldDefinition[] = [
	{ name: 'doc_type', type: 'enum', values: KNOWLEDGE_DOC_TYPES },
	{ name: 'provenance', type: 'text' },
	{ name: 'last_validated_at', type: 'date' },
	{ name: 'review_by', type: 'date' },
	{ name: 'summary', type: 'text', required: true },
	{ name: 'category', type: 'enum', values: KNOWLEDGE_CATEGORIES },
	{
		name: 'confidence',
		type: 'enum',
		values: ['low', 'medium', 'high'],
	},
	{ name: 'tags', type: 'text' },
]

export const KNOWLEDGE_DEFAULT_SETTINGS: ModuleDefaultSettings = {
	display_names: {
		knowledge: KNOWLEDGE_DISPLAY_NAME,
	},
	statuses: {
		knowledge: KNOWLEDGE_STATUSES,
	},
	field_definitions: {
		knowledge: KNOWLEDGE_FIELDS,
	},
	relationship_types: KNOWLEDGE_RELATIONSHIP_TYPES,
}
