/**
 * Mocks for a unit test of a door that asks the one resolver but runs on a fake database. The
 * resolver's own reads (the stop, the switches, the session's origin, the counters) and its
 * records are switched off, so the test pins the rule and pilot paths only. The ceilings have
 * their own tests (resolver-protections.test.ts) and the database ones run in the integration suite.
 */
export const noProtections = {
	protectionsFor: async (_db: unknown, p: { rung: string }) => ({
		result: { rung: p.rung, effects: [], shadowed: [], enforced: [] },
		origin: { outsideContent: false, starterSessionId: null, kind: 'person' },
	}),
	countAllowedCall: async () => {},
	countKindAction: async () => {},
	countKindToday: async () => 0,
	recordProtectionStop: async () => null,
	isAgentStopped: async () => false,
	agentStopKind: async () => null,
}

export const noRecords = {
	recordGateDecision: async () => ({ eventId: 1, wording: {}, initiator: 'unknown' }),
	recordGateFollowUp: async () => ({ eventId: 2 }),
}
