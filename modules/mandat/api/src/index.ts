/**
 * Mandat: one access system for agents. Not open source: see ../../LICENSE. The host app (apps/dev)
 * reaches it through this file only, and it never imports the host.
 */
export {
	GRANT_RUNGS,
	GRANT_RUNG_LABELS,
	type Grant,
	type GrantRow,
	type GrantView,
	type GroupLevelLike,
	OBJECT_WRITE_CAPABILITY,
	STATUS_CHANGE_CAPABILITY,
	accessFromView,
	grantsFromToday,
	levelOfRung,
	objectWriteRung,
	rungOfAccess,
	rungOfLevel,
	viewGrants,
} from './grants'
export { RUNG_ABOVE_TEXT, buildGrantsLine } from './grants-line'
export {
	WRONG_OUTCOMES,
	buildStepUpEvidence,
	checkerAgreed,
	wasWrong,
	type AnswerFacts,
	type CardVerdict,
	type CheckerVerdict,
	type SeenAnswerOptions,
} from './seen-answers'
export {
	SEEN_ANSWERS_MAX_DECISIONS,
	SEEN_ANSWERS_WINDOW_DAYS,
	loadStepUpEvidence,
	type LoadSeenAnswersParams,
} from './seen-answers-store'
export { loadCapabilityGrants } from './store'
export {
	DONE_WHEN_CHECKERS,
	DONE_WHEN_CHECKER_LABELS,
	EXAMPLE_USE_CASE,
	FLOW_RUNG_CAP,
	STEP_UP_SAMPLE,
	USE_CASE_LIMITS,
	buildUseCaseLine,
	capUseCaseForFlow,
	errorBoundPercent,
	grantNarrows,
	parseUseCase,
	readInstalledUseCases,
	stepUpOffer,
	useCaseCause,
	type DoneWhenChecker,
	type DoneWhenLine,
	type InstalledUseCase,
	type PreviousGrant,
	type SeenBy,
	type StepUpEvidence,
	type StepUpOffer,
	type UseCase,
	type UseCaseGrant,
	type UseCaseParse,
} from './use-case'
