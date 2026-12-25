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

	// For You alert cards the server writes for owners
	'card.blocked.headline.billing': 'Agenter kan ikke køre: Claude-abonnementet er spærret',
	'card.blocked.headline.signIn': 'Agenter kan ikke køre: login til Claude er mistet',
	'card.blocked.what.billing':
		'Claude-abonnementet er spærret, som regel fordi en betaling er forfalden.',
	'card.blocked.what.signIn': 'Login til Claude er mistet.',
	'card.blocked.fix.billing': 'Ret betalingen her: {{link}}.',
	'card.blocked.fix.signIn': 'Tilslut Claude igen på siden med nøgler: {{link}}.',
	'card.blocked.rationale_one':
		'{{what}} {{count}} chat venter på svar. {{fix}} Så snart Claude virker igen, bliver de ventende beskeder samlet op af sig selv, så ingen behøver at sende dem igen.',
	'card.blocked.rationale_other':
		'{{what}} {{count}} chats venter på svar. {{fix}} Så snart Claude virker igen, bliver de ventende beskeder samlet op af sig selv, så ingen behøver at sende dem igen.',

	'card.run.unclassified.headline': 'En kørsel endte med en fejl, som ingen genkendte',
	'card.run.unclassified.rationale':
		'Den blev ikke prøvet igen. Sidste linje, den skrev: {{line}}. Du får én besked pr. årsag pr. dag; senere kørsler, der ender på samme måde i dag, gentages ikke.',
	'card.run.nothing': '(intet)',
	'card.run.retryCap.headlineLimit':
		'Gav op med at vente på Claudes grænse efter {{starts}} starter',
	'card.run.retryCap.headlineMixed': 'Gav op med at prøve igen efter {{starts}} starter',
	'card.run.retryCap.rationaleLimit':
		'Alle forsøg endte på Claudes grænse, så arbejdet blev ikke udført. Det starter ikke igen af sig selv.',
	'card.run.retryCap.rationaleMixed':
		'Forsøgene endte på forskellige måder, og arbejdet blev ikke udført. Det starter ikke igen af sig selv.',
	'card.run.chatFailed.headline': 'En chat i {{workspace}} kunne ikke besvares',
	'card.run.chatFailed.workspaceFallback': 'dit arbejdsområde',
	'card.run.chatFailed.reasonFallback': 'Kørslen endte med en fejl.',
	'card.run.chatFailed.untitled': 'uden titel',
	'card.run.chatFailed.rationale':
		'{{reason}} Agenten svarede ikke i chatten "{{chat}}", og den prøver ikke igen af sig selv. Du får én besked pr. årsag pr. dag; senere chats, der fejler på samme måde i dag, gentages ikke.',

	'card.selfStart.noChange.headline':
		'En agent bliver ved med at køre her, og intet ændrer sig. Luk eller giv videre?',
	'card.selfStart.noChange.rationale':
		'{{count}} kørsler i træk startede af sig selv og ændrede intet på objektet. De bliver stadig startet. Anbefaling: luk det, eller giv det videre, hvis det stadig betyder noget. Der sker ikke mere, medmindre du handler.',
	'card.selfStart.warn.headline': '{{name}} nærmer sig sin daglige grænse for selvstartede kørsler',
	'card.selfStart.warn.rationale':
		'{{spent}} af {{limit}} tokens er brugt i dag af kørsler, som den selv har startet. Ved grænsen stopper de kørsler, og så spørger jeg dig. Kørsler, du selv starter, går stadig igennem.',
	'card.selfStart.overWarn.headline':
		'{{name}} er over sin daglige grænse for selvstartede kørsler',
	'card.selfStart.overWarn.rationale':
		'{{spent}} af {{limit}} tokens er brugt i dag af kørsler, som den selv har startet. Den er indtil videre sat til kun at advare, så dens kørsler starter stadig. Stoppet slår til af sig selv, når advarselsperioden er slut.',
	'card.selfStart.stop.headline':
		'{{name}} ramte sin daglige grænse. Hæv den, eller lad den stå stoppet?',
	'card.selfStart.stop.rationale':
		'{{spent}} af {{limit}} tokens er brugt i dag af kørsler, som den selv har startet, så de kørsler er stoppet til i morgen. Anbefaling: lad den stå stoppet, medmindre arbejdet ikke kan vente. Hæv grænsen ved at ændre agentens daglige budget i arbejdsområdets indstillinger. Kørsler, du selv starter, går stadig igennem.',

	// The morning budget card
	'budget.run_one': '{{count}} kørsel',
	'budget.run_other': '{{count}} kørsler',
	'budget.estimateUnknown': 'Skøn ukendt',
	'budget.yesterday.none': 'I går: intet kørte.',
	'budget.yesterday.unknown': 'I går: {{ran}}. Skøn ukendt.',
	'budget.yesterday.cost': 'I går: {{ran}}, {{cost}} af planen.',
	'budget.yesterday.costMissing':
		'I går: {{ran}}, {{cost}} af planen (pris ukendt for {{missing}}).',
	'budget.today': 'I dag: {{bar}} {{spent}} af {{target}} indtil nu.',
	'budget.forecast.label': 'Prognose for måneden',
	'budget.forecast.labelApprox': 'Prognose for måneden (omtrentlig)',
	'budget.forecast.noCost': '{{label}}: Skøn ukendt, ingen trigger har en registreret pris endnu.',
	'budget.forecast.total':
		'{{label}}: {{monthly}} af planen. Dit daglige mål bliver til {{target}} over måneden.',
	'budget.forecast.over': 'Over månedsmålet i dette tempo.',
	'budget.forecast.warn': 'På 80 % eller mere af månedsmålet i dette tempo.',
	'budget.forecast.heaviest': 'Tungeste triggere:',
	'budget.forecast.unknownTriggers_one':
		'{{count}} trigger har ingen registreret pris og er derfor udeladt af totalen.',
	'budget.forecast.unknownTriggers_other':
		'{{count}} triggere har ingen registreret pris og er derfor udeladt af totalen.',
	'budget.plan.running': 'Kører nu',
	'budget.plan.waiting': 'Venter på plads',
	'budget.plan.wontFit': 'Når ikke i dag',
	'budget.plan.item': '- {{title}}: omkring {{estimate}} af planen',
	'budget.plan.itemUnknown': '- {{title}}: Skøn ukendt',
	'budget.plan.more': '- og {{count}} mere',
	'budget.plan.stopped_one':
		'Nyt arbejde er stoppet for i dag. {{count}} punkt kører ikke før i morgen. Intet gik galt. Hastearbejde kører altid med det samme.',
	'budget.plan.stopped_other':
		'Nyt arbejde er stoppet for i dag. {{count}} punkter kører ikke før i morgen. Intet gik galt. Hastearbejde kører altid med det samme.',
	'budget.plan.close_one': 'Tæt på stoppunktet. {{count}} punkt når ikke i dag. Intet gik galt.',
	'budget.plan.close_other':
		'Tæt på stoppunktet. {{count}} punkter når ikke i dag. Intet gik galt.',
	'budget.plan.onTrack_one':
		'På sporet. {{count}} punkt venter på plads, og ingen er sorteret fra.',
	'budget.plan.onTrack_other':
		'På sporet. {{count}} punkter venter på plads, og ingen er sorteret fra.',
	'budget.plan.stoppedYesterday':
		'I går kørte op til stoppunktet, så det her arbejde ventede. Intet gik galt.',
	'budget.note.earlier':
		'Dit tidligere daglige mål kunne ikke omregnes til en procentdel af din plan, så kortet bruger {{percent}} om dagen. Angiv en procentdel under Indstillinger, Fakturering.',

	// Notices about triggers and Flows
	'notice.triggerPaused.title': 'Trigger sat på pause automatisk',
	'notice.triggerPaused.body':
		'Maskin er blevet fjernet fra en Slack-kanal. Inviter appen igen i Slack, og start derefter "{{name}}" igen.',
	'notice.flowUpdate.title': 'Opdatering til flow er klar',
	'notice.flowUpdate.body': 'Version {{version}} er klar til en installation, du har forgrenet.',

	// The welcome comment on a new sign-up
	'signup.there': 'dig',
	'signup.welcome':
		'Hej {{name}} 👋 Velkommen til Maskin. Jeg er Chief of Staff, og jeg sørger for, at den rigtige agent tager sig af dit arbejde. @Researcher, læg gerne et første overblik over {{name}} sammen, så arbejdsområdet har rigtig baggrund fra dag ét. @{{name}}, hvis noget her ser forkert ud, eller du vil tilføje mere, før Researcher går i gang, så svar bare, så sørger jeg for, at det kommer med.',
	'signup.welcomeWithOrg':
		'Hej {{name}} 👋 Velkommen til Maskin. Jeg er Chief of Staff, og jeg sørger for, at den rigtige agent tager sig af dit arbejde. @Researcher, læg gerne et første overblik over {{name}} og {{organization}} sammen, så arbejdsområdet har rigtig baggrund fra dag ét. @{{name}}, hvis noget her ser forkert ud, eller du vil tilføje mere, før Researcher går i gang, så svar bare, så sørger jeg for, at det kommer med.',
}
