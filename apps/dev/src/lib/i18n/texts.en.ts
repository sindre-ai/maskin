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

	// For You alert cards the server writes for owners
	'card.blocked.headline.billing': 'Agents cannot run: the Claude subscription is blocked',
	'card.blocked.headline.signIn': 'Agents cannot run: the Claude sign-in was lost',
	'card.blocked.what.billing':
		'The Claude subscription is blocked, usually because a payment is past due.',
	'card.blocked.what.signIn': 'The sign-in with Claude was lost.',
	'card.blocked.fix.billing': 'Fix the payment at {{link}}.',
	'card.blocked.fix.signIn': 'Connect Claude again on the keys page: {{link}}.',
	'card.blocked.rationale_one':
		'{{what}} {{count}} chat is waiting for an answer. {{fix}} Once Claude works again the waiting messages are picked up by themselves, so nobody has to send them again.',
	'card.blocked.rationale_other':
		'{{what}} {{count}} chats are waiting for an answer. {{fix}} Once Claude works again the waiting messages are picked up by themselves, so nobody has to send them again.',

	'card.run.unclassified.headline': 'A run ended with an error nobody recognised',
	'card.run.unclassified.rationale':
		'It was not retried. Last line it printed: {{line}}. You get one note per cause per day; later runs that end the same way today are not repeated.',
	'card.run.nothing': '(nothing)',
	'card.run.retryCap.headlineLimit': "Gave up waiting on Claude's limit after {{starts}} starts",
	'card.run.retryCap.headlineMixed': 'Gave up retrying after {{starts}} starts',
	'card.run.retryCap.rationaleLimit':
		'Every try ended on the Claude limit, so the work did not run. It will not start again by itself.',
	'card.run.retryCap.rationaleMixed':
		'The tries ended in different ways and the work did not run. It will not start again by itself.',
	'card.run.chatFailed.headline': 'A chat in {{workspace}} could not be answered',
	'card.run.chatFailed.workspaceFallback': 'your workspace',
	'card.run.chatFailed.reasonFallback': 'The run ended with an error.',
	'card.run.chatFailed.untitled': 'untitled',
	'card.run.chatFailed.rationale':
		'{{reason}} The agent did not answer in the chat "{{chat}}", and it will not try again by itself. You get one note per reason per day; later chats that fail the same way today are not repeated.',

	'card.selfStart.noChange.headline':
		'An agent keeps running here and nothing changes. Close or reassign?',
	'card.selfStart.noChange.rationale':
		'{{count}} runs in a row started on their own and changed nothing on the item. They are still starting. Recommended: close it, or reassign it if it still matters. Nothing else happens unless you act.',
	'card.selfStart.warn.headline': '{{name}} is near its daily limit for self-started runs',
	'card.selfStart.warn.rationale':
		'{{spent}} of {{limit}} tokens used today by runs it started on its own. At the limit those runs stop and I will ask you. Runs you start still go through.',
	'card.selfStart.overWarn.headline': '{{name}} is over its daily limit for self-started runs',
	'card.selfStart.overWarn.rationale':
		'{{spent}} of {{limit}} tokens used today by runs it started on its own. It is set to warnings only for now, so its runs still start. The stop switches on by itself after the warn-only period ends.',
	'card.selfStart.stop.headline': '{{name}} hit its daily limit. Raise it or leave it stopped?',
	'card.selfStart.stop.rationale':
		'{{spent}} of {{limit}} tokens used today by runs it started on its own, so those runs are stopped until tomorrow. Recommended: leave it stopped unless this work cannot wait. To raise the limit, change the agent daily budget in the workspace settings. Runs you start still go through.',

	// The morning budget card
	'budget.run_one': '{{count}} run',
	'budget.run_other': '{{count}} runs',
	'budget.estimateUnknown': 'Estimate unknown',
	'budget.yesterday.none': 'Yesterday: nothing ran.',
	'budget.yesterday.unknown': 'Yesterday: {{ran}}. Estimate unknown.',
	'budget.yesterday.cost': 'Yesterday: {{ran}}, {{cost}} of plan.',
	'budget.yesterday.costMissing':
		'Yesterday: {{ran}}, {{cost}} of plan (cost unknown for {{missing}}).',
	'budget.today': 'Today: {{bar}} {{spent}} of {{target}} so far.',
	'budget.forecast.label': 'Month forecast',
	'budget.forecast.labelApprox': 'Month forecast (approximate)',
	'budget.forecast.noCost': '{{label}}: Estimate unknown, no trigger has a recorded cost yet.',
	'budget.forecast.total':
		'{{label}}: {{monthly}} of plan. Your daily target adds up to {{target}} over the month.',
	'budget.forecast.over': 'Over the month target at this pace.',
	'budget.forecast.warn': 'At 80% or more of the month target at this pace.',
	'budget.forecast.heaviest': 'Heaviest triggers:',
	'budget.forecast.unknownTriggers_one':
		'{{count}} trigger has no recorded cost, so it is left out of the total.',
	'budget.forecast.unknownTriggers_other':
		'{{count}} triggers have no recorded cost, so they are left out of the total.',
	'budget.plan.running': 'Running now',
	'budget.plan.waiting': 'Waiting for room',
	'budget.plan.wontFit': "Won't fit today",
	'budget.plan.item': '- {{title}}: about {{estimate}} of plan',
	'budget.plan.itemUnknown': '- {{title}}: Estimate unknown',
	'budget.plan.more': '- and {{count}} more',
	'budget.plan.stopped_one':
		'New work has stopped for today. {{count}} item will not run until tomorrow. Nothing failed. Urgent work always runs at once.',
	'budget.plan.stopped_other':
		'New work has stopped for today. {{count}} items will not run until tomorrow. Nothing failed. Urgent work always runs at once.',
	'budget.plan.close_one':
		'Close to the stop point. {{count}} item will not fit today. Nothing failed.',
	'budget.plan.close_other':
		'Close to the stop point. {{count}} items will not fit today. Nothing failed.',
	'budget.plan.onTrack_one': 'On track. {{count}} item waits for room and none are left out.',
	'budget.plan.onTrack_other': 'On track. {{count}} items wait for room and none are left out.',
	'budget.plan.stoppedYesterday':
		'Yesterday ran up to the stop point, so this work waited. Nothing failed.',
	'budget.note.earlier':
		'Your earlier daily target could not be turned into a percent of your plan, so this card uses {{percent}} a day. Set a percent in Settings, Billing.',

	// Notices about triggers and Flows
	'notice.triggerPaused.title': 'Trigger auto-paused',
	'notice.triggerPaused.body':
		'Maskin was removed from a Slack channel — reinvite the app in Slack, then resume "{{name}}".',
	'notice.flowUpdate.title': 'Flow update available',
	'notice.flowUpdate.body': 'Version {{version}} is available for a forked install.',

	// The welcome comment on a new sign-up
	'signup.there': 'there',
	'signup.welcome':
		"Hi {{name}} 👋 Welcome to Maskin — I'm Chief of Staff, I make sure the right agent picks up your work. @Researcher — please put together a first-pass brief on {{name}} so the workspace has real context from day one. @{{name}} — if anything here looks off or you'd like to add more before Researcher gets started, just reply and I'll make sure it gets folded in.",
	'signup.welcomeWithOrg':
		"Hi {{name}} 👋 Welcome to Maskin — I'm Chief of Staff, I make sure the right agent picks up your work. @Researcher — please put together a first-pass brief on {{name}} and {{organization}} so the workspace has real context from day one. @{{name}} — if anything here looks off or you'd like to add more before Researcher gets started, just reply and I'll make sure it gets folded in.",
} as const

export type TextKey = keyof typeof enTexts
