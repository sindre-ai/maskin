import Foundation

/// The second line of a Team row (spec 7 §6, "Live row status"). Pure: every signal arrives as a
/// value so the precedence (typing beats a draft beats working beats the plain preview) is tested
/// without a view.
public struct ConversationRowStatus: Equatable, Sendable {
	/// What the latest outgoing message is doing. `read` needs read receipts, which the API does
	/// not report yet; the case exists so the row is ready when it does.
	public enum Tick: Equatable, Sendable {
		case sending, sent, read, failed

		public var symbol: String {
			switch self {
			case .sending: "…"
			case .sent: "✓"
			case .read: "✓✓"
			case .failed: "!"
			}
		}
	}

	public enum Prefix: Equatable, Sendable {
		/// "typing…" replaces the preview.
		case typing
		/// "▮▮▮ Working ·" (one agent) or "n working ·" before the preview.
		case working(Int)
		case tick(Tick)
	}

	public var prefix: Prefix?
	/// The text after the prefix; empty while typing.
	public var preview: String { didSet { previewPieces = nil } }
	/// The preview in runs, when part of it is a muted "link" word; `nil` when it is all plain text.
	public var previewPieces: [ChatPreviewText.Piece]?
	public var isDraft: Bool
	public var mentionsYou: Bool
	/// Who is running, by first name, so the row can say "Forge is working".
	public var workingNames: [String]

	public init(
		prefix: Prefix? = nil, preview: String, previewPieces: [ChatPreviewText.Piece]? = nil, isDraft: Bool = false,
		mentionsYou: Bool = false, workingNames: [String] = []
	) {
		self.workingNames = workingNames
		self.prefix = prefix
		self.preview = preview
		self.previewPieces = previewPieces
		self.isDraft = isDraft
		self.mentionsYou = mentionsYou
	}

	/// The label for a working prefix.
	public static func workingLabel(_ count: Int) -> String { count <= 1 ? L10n.tr("Working") : L10n.tr("{{count}} working", ["count": String(count)]) }

	/// "Forge is working", "Forge and Ida are working", "3 working"; the plain label without names.
	public var workingText: String {
		guard case .working(let n) = prefix else { return "" }
		switch workingNames.count {
		case 1 where n == 1: return L10n.tr("{{name}} is working", ["name": workingNames[0]])
		case 2 where n == 2:
			return L10n.tr("{{first}} and {{second}} are working", ["first": workingNames[0], "second": workingNames[1]])
		default: return Self.workingLabel(n)
		}
	}

	/// What the row says when the conversation has no message yet.
	public static var noMessages: String { L10n.tr("No messages yet") }

	/// - Parameters:
	///   - draft: unsent text for this conversation, if any.
	///   - typing: an agent is composing a reply right now.
	///   - workingAgents: agents in this conversation that are running.
	///   - tick: the state of your latest message when the last message is yours.
	///   - mentionsYou: an unread message mentions you.
	///   - displayedTitle: the title the row shows (defaults to the conversation's own title).
	///   - me: the signed-in actor; without it the author's name is always kept.
	public static func make(
		conversation: ConversationSummary, draft: String? = nil, typing: Bool = false,
		workingAgents: Int = 0, workingNames: [String] = [], tick: Tick? = nil, mentionsYou: Bool = false,
		displayedTitle: String? = nil, me: String? = nil
	) -> ConversationRowStatus {
		let mention = mentionsYou && conversation.isUnread
		if typing { return ConversationRowStatus(prefix: .typing, preview: "", mentionsYou: mention) }
		if let draft = draft?.trimmingCharacters(in: .whitespacesAndNewlines), !draft.isEmpty {
			return ConversationRowStatus(preview: L10n.tr("Draft: {{text}}", ["text": draft]), isDraft: true, mentionsYou: mention)
		}
		let pieces = conversation.snippet.map(ChatPreviewText.linePieces) ?? []
		let text = pieces.map(\.text).joined()
		var preview = text.isEmpty ? noMessages : text
		var lead = ""
		var prefix: Prefix?
		if workingAgents > 0 {
			prefix = .working(workingAgents)
		} else if tick == .sent, !text.isEmpty {
			// Your own last message reads "You: …" rather than a tick; sending and failed keep their mark.
			lead = L10n.tr("You: ")
		} else if let tick {
			prefix = .tick(tick)
		} else if !text.isEmpty, let authorLead = conversation.snippetAuthorLead(displayedTitle: displayedTitle ?? conversation.title, me: me)
		{
			lead = authorLead
		}
		var previewPieces: [ChatPreviewText.Piece]?
		if !lead.isEmpty { preview = lead + text }
		if pieces.contains(where: \.isLink) {
			previewPieces = (lead.isEmpty ? [] : [ChatPreviewText.Piece(lead)]) + pieces
		}
		return ConversationRowStatus(
			prefix: prefix, preview: preview, previewPieces: previewPieces, mentionsYou: mention,
			workingNames: workingNames)
	}

	/// A flow row: `{agent}: {first clause of the last post}` with a working prefix while agents run.
	public static func make(flow: TeamFlowRoom) -> ConversationRowStatus {
		let text = flow.lastPostText.map(ChatPreviewText.plain) ?? ""
		var preview = text.isEmpty ? noMessages : ChatPreviewText.firstClause(text)
		// A post by the agent that shares the flow's name does not repeat it ("Outreach: ..." under Outreach).
		if !text.isEmpty, let who = flow.lastPostAuthor, !who.isEmpty, !NameMatch.same(who, flow.name) {
			preview = "\(who): \(preview)"
		}
		return ConversationRowStatus(
			prefix: flow.workingCount > 0 ? .working(flow.workingCount) : nil, preview: preview)
	}

	/// What a screen reader hears for the whole line.
	public var accessibilityText: String {
		var parts: [String] = []
		switch prefix {
		case .typing: parts.append(L10n.tr("typing"))
		case .working: parts.append(workingText)
		case .tick(.sending): parts.append(L10n.tr("sending"))
		case .tick(.sent): parts.append(L10n.tr("sent"))
		case .tick(.read): parts.append(L10n.tr("read"))
		case .tick(.failed): parts.append(L10n.tr("not sent"))
		case nil: break
		}
		if !preview.isEmpty { parts.append(preview) }
		if mentionsYou { parts.append(L10n.tr("mentions you")) }
		return parts.joined(separator: ", ")
	}
}
