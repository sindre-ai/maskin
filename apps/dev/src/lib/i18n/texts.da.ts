import type { TextKey } from './texts.en'

/** Danish text for texts.en.ts. Plain and direct: "du", not "De". Product names stay as they are. */
export const daTexts: Record<TextKey, string> = {
	'layout.stop': 'Stop disse e-mails',

	// Summary email
	'digest.needsYou': 'Venter på dig',
	'digest.updates': 'Opdateringer',
	'digest.nextStepHeading': 'Næste skridt',
	'digest.group.objects': 'Objekter',
	'digest.group.flows': 'Flows',
	'digest.group.chats': 'Chats',
	'digest.need_one': '{{count}} venter på dig',
	'digest.need_other': '{{count}} venter på dig',
	'digest.update_one': '{{count}} opdatering',
	'digest.update_other': '{{count}} opdateringer',
	'digest.otherUpdate_one': '{{count}} anden opdatering',
	'digest.otherUpdate_other': '{{count}} andre opdateringer',
	'digest.subjectBoth': '{{need}}, {{other}}',
	'digest.preheaderEmpty': 'Se, hvad der er nyt i Maskin.',
	'digest.preheaderMore_one': '{{first}} og 1 mere ulæst.',
	'digest.preheaderMore_other': '{{first}} og {{count}} flere ulæste.',
	'digest.moreWaiting': '{{count}} mere venter på dig i Maskin',
	'digest.moreUpdates': '{{count}} mere i Maskin',
	'digest.due': 'Frist {{when}}',
	'digest.asked': 'Spurgt {{when}}',
	'digest.rowLine': '{{line}}, {{time}}',
	'digest.openMaskin': 'Åbn Maskin',
	'digest.footerDaily':
		'Én e-mail om dagen i stedet for én pr. besked. Den viser, hvad der stadig er ulæst, når den sendes kl. {{time}}.',
	'digest.footerWeekly':
		'Én e-mail om ugen i stedet for én pr. besked. Den viser, hvad der stadig er ulæst, når den sendes kl. {{time}}.',
	'digest.lesson1':
		'Et kort er noget, en agent har brug for fra dig: en beslutning, et udkast til gennemsyn eller et svar. Når der venter et, åbner knappen nedenfor det.',
	'digest.lesson2':
		'Et flow er et hold af agenter, der bliver ved med at arbejde på en opgave for dig, efter en tidsplan eller når der sker noget. På siden Flows kan du se, hvad dine laver.',
	'digest.lesson3': 'Åbn et resultat, du ikke har set endnu. Du kan svare agenten i chatten.',
	'digest.step.openCard': 'Åbn det kort, der venter på dig.',
	'digest.step.openTopCard': 'Åbn kortet øverst først.',
	'digest.step.createFlow': 'Opret dit første flow, en rutine dine agenter gentager for dig.',
	'digest.step.inviteTeammate':
		'Invitér en kollega, så dine agenter kan arbejde for flere end dig.',
	'digest.pickHeading': 'Tip fra Marketplace',
	'digest.pickWhy': 'du bruger allerede {{have}}, og det her er endnu et flow til {{useCase}}.',
	'digest.pickWhyLine': 'Derfor ser du det her: {{why}}',
	'digest.pickCost': 'Opsætning og pris står på flowets side i Marketplace.',
	'digest.pickSee': 'Se flowet',
	'digest.pickDismiss': 'Ikke brugbart',
	'digest.mentioned': '{{name}} nævnte dig',
	'digest.finishedRun_one': 'Er færdig med en kørsel',
	'digest.finishedRun_other': 'Er færdig med {{count}} kørsler',
	'digest.newMessage_one': '{{count}} ny besked',
	'digest.newMessage_other': '{{count}} nye beskeder',
	'digest.chatFallback': 'Chat',
	'digest.review': 'Gennemse',
	'digest.reply': 'Svar',

	// Object types as a label
	'type.bet': 'Bet',
	'type.task': 'Opgave',
	'type.insight': 'Indsigt',
	'type.knowledge': 'Viden',
	'type.company': 'Virksomhed',
	'type.contact': 'Kontakt',
	'type.content': 'Indhold',
	'type.event': 'Begivenhed',
	'type.meeting': 'Møde',
	'type.loop': 'Flow',
	'type.chat': 'Chat',
	'type.card': 'Kort',

	// Flow activity email
	'flowActivity.subject_one': '{{name}}: {{count}} kørsel er færdig',
	'flowActivity.subject_other': '{{name}}: {{count}} kørsler er færdige',
	'flowActivity.runFinished': "{{agent}} er færdig med '{{title}}'",
	'flowActivity.runFinishedTask': '{{agent}} er færdig med en opgave',
	'flowActivity.aRunFinished': 'En kørsel er færdig',
	'flowActivity.more': 'og {{count}} mere',
	'flowActivity.open': 'Åbn flowet',

	// Plan limit email
	'planLimit.greeting': 'Hej {{name}},',
	'planLimit.greetingNoName': 'Hej,',
	'planLimit.trialSubject': 'Du har brugt hele dit forbrug i Maskin-prøveperioden',
	'planLimit.paidSubject': 'Du har brugt hele din Maskin-plan for denne måned',
	'planLimit.trialBody1':
		'Dit arbejdsområde {{workspace}} har brugt alt det forbrug, der følger med den gratis prøveperiode, så nyt arbejde er sat på pause. Alt det, du har bygget, er stadig der.',
	'planLimit.trialBody2':
		'Vælg en plan for at komme videre. Arbejdet går i gang igen, så snart du har gjort det.',
	'planLimit.paidBody1':
		'Dit arbejdsområde {{workspace}} har brugt 100 % af {{plan}}-planen. Nyt arbejde venter, til din plan fornyes den {{date}}. Intet går tabt, og alt det, der allerede er lavet, bliver liggende.',
	'planLimit.paidBody2': 'Vil du videre før da, kan du skifte plan.',
	'planLimit.trialButton': 'Vælg en plan',
	'planLimit.paidButton': 'Skift plan',
	'planLimit.trialPreheader': 'Nyt arbejde er sat på pause, til du vælger en plan.',
	'planLimit.paidPreheader': 'Nyt arbejde venter, til din plan fornyes.',
	'mail.signoff': 'Hilsen',
	'mail.signature': 'Maskin',

	// Support chat email
	'supportChat.lead': '{{sender}} fra Maskin har skrevet til dig i Maskin:',
	'supportChat.subject': '{{sender}} fra Maskin har skrevet til dig',
	'supportChat.openToAnswer': 'Åbn chatten for at svare:',
	'supportChat.open': 'Åbn chatten',
	'supportChat.footer':
		'Du får den her, når en besked fra Maskin-teamet har været ulæst et stykke tid.',

	// Push notifications and the notifications behind them
	'push.chatRollup_one': '{{count}} svar mere',
	'push.chatRollup_other': '{{count}} svar mere',
	'push.needRollup': '{{count}} ting venter på dig',
	'push.before': 'Inden {{when}}',
	'push.overdue': 'Forsinket siden {{when}}',
	'push.reply': 'Svar',
	'push.agentsWorking': '{{count}} agenter arbejder',
	'notify.agentQuestion': '{{name}} har et spørgsmål',
	'notify.anAgent': 'En agent',
	'notify.mentioned': '{{name}} nævnte dig',
	'notify.someone': 'Nogen',
	'notify.betSucceeded': 'Bet lykkedes: {{title}}',
	'notify.betPaused': 'Bet sat på pause: {{title}}',
	'notify.betFailed': 'Bet slog fejl: {{title}}',
}
