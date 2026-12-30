import Foundation

extension ChatStore {
	/// The question an agent asked in the main chat last, when nobody has answered, dismissed or
	/// written past it. Only the newest counts, as on the web: an older question that is still open
	/// was left behind when the agent asked again, so it is never put back on the Waiting for you
	/// card when the newest one is closed. A helper's question (it waits on a pick only) is left out.
	public func openQuestion(by agentID: String) -> ChatMessage? {
		let answered = answeredQuestionIDs
		let newest = messages.last { message in
			message.actorID == agentID && !message.questions.isEmpty && !message.isHelperQuestion
				&& message.threadRootID == nil && message.serverID != nil
		}
		guard let newest, let id = newest.serverID, !answered.contains(id),
			questionCardStatus[id]?.closedWithoutAnswer != true
		else { return nil }
		return newest
	}

	/// The question an agent is waiting on, for the activity card's Waiting for you state: it has an
	/// open question and either no live turn (the session is idle) or its newest step is the ask
	/// itself. An agent that asked and then carried on working is just working.
	public func waitingQuestion(by agentID: String, at date: Date? = nil) -> ChatMessage? {
		guard let question = openQuestion(by: agentID) else { return nil }
		guard let session = liveSessions(at: date).first(where: { $0.actorID == agentID }) else {
			return question
		}
		let newest = trace?.liveTurn(sessionID: session.id)?.currentStep
		return PlainActivity.isAsk(newest) ? question : nil
	}
}
