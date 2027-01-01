import { describe, expect, it } from 'vitest'
import { toolPhrase } from '../../lib/i18n/tool-phrase'
import { mentionsText } from '../../services/briefing-email-text'

describe('toolPhrase', () => {
	it('keeps the English phrase, singular for one', () => {
		expect(toolPhrase('en', 'calendar changes', 2)).toBe('calendar changes')
		expect(toolPhrase('en', 'calendar changes', 1)).toBe('calendar change')
		expect(toolPhrase('en', 'tool requests', 1)).toBe('tool request')
	})

	it('words the tool and the kind in Danish, one compound word', () => {
		expect(toolPhrase('da', 'calendar changes', 2)).toBe('kalenderændringer')
		expect(toolPhrase('da', 'Slack requests', 1)).toBe('Slack-anmodning')
		expect(toolPhrase('da', 'email removals', 3)).toBe('mailsletninger')
		expect(toolPhrase('da', 'tool requests', 2)).toBe('værktøjsanmodninger')
	})

	it('leaves a phrase it does not know as it was', () => {
		expect(toolPhrase('da', 'odd things', 2)).toBe('odd things')
	})
})

describe('mentionsText in Danish', () => {
	it('writes the approvals and the other mentions in Danish', () => {
		expect(
			mentionsText({ approvals: [{ what: 'calendar changes', count: 2 }], other: 1 }, 'da'),
		).toBe('Godkend 2 kalenderændringer · 1 anden omtale')
	})
})
