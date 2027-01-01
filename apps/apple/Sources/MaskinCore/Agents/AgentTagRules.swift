import Foundation

/// What the server accepts for an agent's tags, so the screen refuses what it would refuse and says
/// why in the same words as the web. Mirrors `tagListSchema` in `packages/shared`: up to 10 tags of
/// up to 40 characters, trimmed, case kept. An agent's team is its first tag in A to Z order.
public enum AgentTagRules {
	public static let maxCount = 10
	public static let maxLength = 40

	public static var duplicateMessage: String { L10n.tr("Already on this agent.") }
	public static var tooManyMessage: String {
		L10n.tr("An agent can have up to {{count}} tags.", ["count": String(maxCount)])
	}
	public static var busyMessage: String { L10n.tr("Still saving another change. Try again in a moment.") }
	public static var hint: String {
		L10n.tr("An agent's team is its first tag in A to Z order, so it sits in one team.")
	}

	/// The list after adding `raw`, or why it can't be added. A blank entry is `.blank` (nothing to
	/// say to the person); a name already on the agent, in any case, is refused.
	public static func adding(_ raw: String, to tags: [String]) -> Result<[String], Failure> {
		let tag = String(raw.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxLength))
		if tag.isEmpty { return .failure(.blank) }
		if tags.contains(where: { $0.caseInsensitiveCompare(tag) == .orderedSame }) {
			return .failure(.duplicate)
		}
		if tags.count >= maxCount { return .failure(.tooMany) }
		return .success(tags + [tag])
	}

	public enum Failure: Error, Equatable, Sendable {
		case blank, duplicate, tooMany, busy

		/// The line shown under the field; nil for a blank entry, which just closes it.
		public var message: String? {
			switch self {
			case .blank: nil
			case .duplicate: AgentTagRules.duplicateMessage
			case .tooMany: AgentTagRules.tooManyMessage
			case .busy: AgentTagRules.busyMessage
			}
		}
	}
}
