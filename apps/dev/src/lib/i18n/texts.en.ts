/**
 * The text the server itself writes to a person: emails and the words in push notifications.
 * English is the source. texts.da.ts must have every key (the type enforces it) and the same
 * {{slots}} (a test checks that). A slot is {{name}}. Plural keys come as key_one and key_other
 * with the slot {{count}}; ask for them with the base key. Write whole sentences with slots,
 * never a sentence built from pieces: Danish word order differs.
 */
export const enTexts = {
	'layout.stop': 'Stop these emails',

	// Summary email
	'digest.needsYou': 'Needs you',
	'digest.updates': 'Updates',
	'digest.nextStepHeading': 'Next step',
	'digest.group.objects': 'Objects',
	'digest.group.flows': 'Flows',
	'digest.group.chats': 'Chats',
	'digest.need_one': '{{count}} needs you',
	'digest.need_other': '{{count}} need you',
	'digest.update_one': '{{count}} update',
	'digest.update_other': '{{count}} updates',
	'digest.otherUpdate_one': '{{count}} other update',
	'digest.otherUpdate_other': '{{count}} other updates',
	'digest.subjectBoth': '{{need}}, {{other}}',
	'digest.preheaderEmpty': 'See what is new in Maskin.',
	'digest.preheaderMore_one': '{{first}}, and {{count}} more unread.',
	'digest.preheaderMore_other': '{{first}}, and {{count}} more unread.',
	'digest.moreWaiting': '{{count}} more waiting for you in Maskin',
	'digest.moreUpdates': '{{count}} more in Maskin',
	'digest.due': 'Due {{when}}',
	'digest.asked': 'Asked {{when}}',
	'digest.rowLine': '{{line}}, {{time}}',
	'digest.openMaskin': 'Open Maskin',
	'digest.footerDaily':
		'One email a day instead of one per notification. It lists what is still unread when it goes out, at {{time}}.',
	'digest.footerWeekly':
		'One email a week instead of one per notification. It lists what is still unread when it goes out, at {{time}}.',
	'digest.lesson1':
		'A card is something an agent needs from you: a decision, a draft to check or an answer. When one is waiting, the button below opens it.',
	'digest.lesson2':
		'A flow is a team of agents that keeps working on a job for you, on a schedule or when something happens. The Flows page shows what yours are doing.',
	'digest.lesson3': 'Open any result you have not seen yet. You can reply to the agent in chat.',
	'digest.step.openCard': 'Open the card that needs you.',
	'digest.step.openTopCard': 'Open the card at the top first.',
	'digest.step.createFlow': 'Create your first flow, a routine your agents repeat for you.',
	'digest.step.inviteTeammate':
		'Invite a teammate, so your agents can work for more than just you.',
	'digest.pickHeading': 'Marketplace pick',
	'digest.pickWhy': 'you already use {{have}}, and this is another flow for {{useCase}}.',
	'digest.pickWhyLine': 'Why you see this: {{why}}',
	'digest.pickCost': 'Setup and cost are on its Marketplace page.',
	'digest.pickSee': 'See the flow',
	'digest.pickDismiss': 'Not useful',
	'digest.mentioned': '{{name}} mentioned you',
	'digest.finishedRun_one': 'Finished a run',
	'digest.finishedRun_other': 'Finished {{count}} runs',
	'digest.newMessage_one': '{{count}} new message',
	'digest.newMessage_other': '{{count}} new messages',
	'digest.chatFallback': 'Chat',
	'digest.review': 'Review',
	'digest.reply': 'Reply',

	// Object types as a label
	'type.bet': 'Bet',
	'type.task': 'Task',
	'type.insight': 'Insight',
	'type.knowledge': 'Knowledge',
	'type.company': 'Company',
	'type.contact': 'Contact',
	'type.content': 'Content',
	'type.event': 'Event',
	'type.meeting': 'Meeting',
	'type.loop': 'Flow',
	'type.chat': 'Chat',
	'type.card': 'Card',

	// Flow activity email
	'flowActivity.subject_one': '{{name}}: {{count}} run finished',
	'flowActivity.subject_other': '{{name}}: {{count}} runs finished',
	'flowActivity.runFinished': "{{agent}} finished '{{title}}'",
	'flowActivity.runFinishedTask': '{{agent}} finished a task',
	'flowActivity.aRunFinished': 'A run finished',
	'flowActivity.more': 'and {{count}} more',
	'flowActivity.open': 'Open the flow',

	// Plan limit email
	'planLimit.greeting': 'Hey {{name}},',
	'planLimit.greetingNoName': 'Hey there,',
	'planLimit.trialSubject': 'Your Maskin trial usage is used up',
	'planLimit.paidSubject': 'Your Maskin plan is used up for this month',
	'planLimit.trialBody1':
		'Your {{workspace}} workspace has used all of the usage that comes with the free trial, so new work is paused. Everything you have built is still there.',
	'planLimit.trialBody2': 'To keep going, pick a plan. Work starts again as soon as you do.',
	'planLimit.paidBody1':
		'Your {{workspace}} workspace has used 100% of its {{plan}} plan. New work waits until your plan renews on {{date}}. Nothing is lost, and everything already done stays where it is.',
	'planLimit.paidBody2': 'If you want to keep going before then, you can change plan.',
	'planLimit.trialButton': 'Choose a plan',
	'planLimit.paidButton': 'Change plan',
	'planLimit.trialPreheader': 'New work is paused until you pick a plan.',
	'planLimit.paidPreheader': 'New work waits until your plan renews.',
	'mail.signoff': 'Best,',
	'mail.signature': 'Maskin',

	// Support chat email
	'supportChat.lead': '{{sender}} from Maskin wrote to you in Maskin:',
	'supportChat.subject': '{{sender}} from Maskin wrote to you',
	'supportChat.openToAnswer': 'Open the chat to answer:',
	'supportChat.open': 'Open the chat',
	'supportChat.footer':
		'You get this when a message from the Maskin team has been unread for a while.',

	// Push notifications and the notifications behind them
	'push.chatRollup_one': '{{count}} more reply',
	'push.chatRollup_other': '{{count}} more replies',
	'push.needRollup': '{{count}} things need you',
	'push.before': 'Before {{when}}',
	'push.overdue': 'Overdue since {{when}}',
	'push.reply': 'Reply',
	'push.agentsWorking': '{{count}} agents working',
	'notify.agentQuestion': '{{name}} has a question',
	'notify.anAgent': 'An agent',
	'notify.mentioned': '{{name}} mentioned you',
	'notify.someone': 'Someone',
	'notify.betSucceeded': 'Bet succeeded: {{title}}',
	'notify.betPaused': 'Bet paused: {{title}}',
	'notify.betFailed': 'Bet failed: {{title}}',
} as const

export type TextKey = keyof typeof enTexts
