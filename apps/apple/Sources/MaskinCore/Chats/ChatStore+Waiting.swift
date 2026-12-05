import Foundation

extension ChatStore {
	/// The newest question an agent asked in the main chat that nobody has answered, dismissed or
	/// written past. A helper's question (it waits on a pick only) is left out.
	public func openQuestion(by agentID: String) -> ChatMessage? {
		let answered = answeredQuestionIDs
		return messages.last { message in
			guard message.actorID == agentID, !message.questions.isEmpty, !message.isHelperQuestion,
				message.threadRootID == nil, let id = message.serverID
			else { return false }
			return !answered.contains(id)
		}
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
