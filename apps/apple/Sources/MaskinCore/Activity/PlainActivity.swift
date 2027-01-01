import Foundation

/// The plain words of the activity card: one state line while an agent
/// works, one sentence per step, and the finished line. The wording matches the web's
/// `plain-activity` and the card spec (Copy). A step row names its tool beside the sentence, and the
/// state line says "Using <tool>" for a tool with no plain line (spec "Four fixes", 2 Dec).
public enum PlainActivity {
	// Computed, not stored: the wording follows a language switch.
	public static var working: String { L10n.tr("Working") }
	public static var thinking: String { L10n.tr("Thinking") }
	public static var waitingForAnswer: String { L10n.tr("Waiting for your answer") }
	public static var couldNotStart: String { L10n.tr("The session could not be started.") }
	public static var sendAnother: String { L10n.tr("Send another message to continue.") }

	// MARK: - State line

	/// Tools whose plain name can't be guessed from the verb in front of them. The lines are English
	/// catalog keys; `line(for:)` looks them up when shown.
	private static let toolLines: [String: String] = [
		"post_conversation_message": "Writing a reply",
		"get_comments": "Reading comments",
		"create_comment": "Writing a comment",
		"list_triggers": "Checking triggers",
		"get_trigger": "Checking triggers",
		"ask_user_question": "Waiting for your answer",
		"Read": "Reading files",
		"LS": "Looking through files",
		"Glob": "Looking through files",
		"Grep": "Looking through files",
		"Edit": "Editing files",
		"MultiEdit": "Editing files",
		"Write": "Editing files",
		"NotebookEdit": "Editing files",
		"WebSearch": "Searching the web",
		"WebFetch": "Reading a web page",
		"TodoWrite": "Planning",
		"ExitPlanMode": "Planning",
	]

	/// Verb prefixes that read the same whatever the tool is about.
	private static let verbLines: [(prefix: String, line: String)] = [
		("get_", "Looking things up"),
		("list_", "Looking things up"),
		("search_", "Looking things up"),
		("create_", "Saving changes"),
		("update_", "Saving changes"),
	]

	/// What the agent is doing now, in one plain line. The newest step speaks for the agent; when it
	/// is a shell command (which never does) the line comes from the step before it. "Working" only
	/// when no step has anything plain to say.
	public static func stateLine(for steps: [ActivityStep]) -> String {
		guard let current = steps.last(where: \.isRunning) ?? steps.last else { return working }
		if current.kind == .thinking { return thinking }
		for step in steps.reversed() {
			if let line = line(for: step) { return line }
		}
		return working
	}

	private static func line(for step: ActivityStep) -> String? {
		switch step.kind {
		case .text: return L10n.tr("Writing a reply")
		case .error: return working
		case .thinking: return nil
		case .toolUse:
			guard let tool = step.tool else { return working }
			if tool.lowercased() == "bash" || tool.lowercased() == "bashoutput" { return nil }
			if let exact = toolLines[tool] { return L10n.tr(exact) }
			if let verb = verbLines.first(where: { tool.hasPrefix($0.prefix) }) { return L10n.tr(verb.line) }
			return L10n.tr("Using {{tool}}", ["tool": toolName(tool)])
		}
	}

	// MARK: - Waiting

	/// The step is the agent asking the person a question.
	public static func isAsk(_ step: ActivityStep?) -> Bool {
		step?.kind == .toolUse && step?.tool == "ask_user_question"
	}

	// MARK: - Step rows

	/// One sentence for a step in the Steps list.
	public static func sentence(for step: ActivityStep) -> String {
		L10n.tr(englishSentence(for: step))
	}

	/// The sentence in English, which is the catalog key and what `symbol(for:)` tells apart.
	private static func englishSentence(for step: ActivityStep) -> String {
		switch step.kind {
		case .thinking: return "Thought"
		case .text: return "Wrote a reply"
		case .error: return "Hit an error"
		case .toolUse:
			guard let tool = step.tool else { return fallbackSentence(for: step) }
			switch tool {
			case "post_conversation_message": return "Wrote a reply"
			case "ask_user_question": return "Asked you a question"
			case "Read", "LS": return "Read a file"
			case "Edit", "MultiEdit", "Write", "NotebookEdit": return "Edited a file"
			case "Bash", "BashOutput": return "Ran a command"
			case "WebSearch", "WebFetch": return "Searched the web"
			case "Glob", "Grep", "ToolSearch": return "Looked things up"
			default:
				if tool.hasPrefix("get_") || tool.hasPrefix("list_") || tool.hasPrefix("search_") {
					return "Looked things up"
				}
				if tool.hasPrefix("create_") || tool.hasPrefix("update_") { return "Saved changes" }
				return "Used a tool"
			}
		}
	}

	/// The tool's own name as the row shows it. A tool from a connected service shows the service
	/// first: "mcp__github-sindre-ai__search_code" reads "github-sindre-ai search_code".
	public static func toolName(_ raw: String) -> String {
		guard raw.hasPrefix("mcp__") else { return raw }
		let parts = raw.dropFirst("mcp__".count).components(separatedBy: "__")
		guard parts.count >= 2, !parts[0].isEmpty else { return raw }
		return "\(parts[0]) \(parts.dropFirst().joined(separator: "__"))"
	}

	/// The sentence of a Steps row, now that the tool's own name stands beside it: a step with no
	/// plain sentence reads "Used" (the name says the rest), never "Used a tool".
	public static func rowSentence(for step: ActivityStep) -> String {
		let plain = englishSentence(for: step)
		return L10n.tr(plain == "Used a tool" && step.tool != nil ? "Used" : plain)
	}

	/// What a Steps row reads aloud: "Looked things up, list_objects, done".
	public static func rowSpoken(for step: ActivityStep, state: String) -> String {
		[rowSentence(for: step), step.tool.map(toolName), state].compactMap { $0 }.joined(separator: ", ")
	}

	/// A step with no tool name (older cached trace, server body): the category still says enough.
	private static func fallbackSentence(for step: ActivityStep) -> String {
		switch step.category {
		case .reply: return "Wrote a reply"
		case .read: return "Read a file"
		case .edit: return "Edited a file"
		case .run: return "Ran a command"
		case .search: return "Looked things up"
		case .web: return "Searched the web"
		case .create: return "Saved changes"
		case .delegate, .other, .none: return "Used a tool"
		}
	}

	/// The SF Symbol drawn beside a step's sentence.
	public static func symbol(for step: ActivityStep) -> String {
		switch englishSentence(for: step) {
		case "Thought": return "ellipsis.bubble"
		case "Wrote a reply": return "text.bubble"
		case "Asked you a question": return "questionmark.bubble"
		case "Read a file": return "doc.text"
		case "Edited a file": return "pencil"
		case "Saved changes": return "square.and.arrow.down"
		case "Ran a command": return "terminal"
		case "Searched the web": return "globe"
		case "Looked things up": return "magnifyingglass"
		default: return "wrench.and.screwdriver"
		}
	}

	// MARK: - Finished, failed, stopped

	/// The finished turn in one quiet line: what the agent did in plain words, then the time. "Looked up
	/// 2 things · 41s". A turn with no known duration shows the summary alone.
	public static func finishedLine(steps: [ActivityStep], duration: TimeInterval? = nil) -> String {
		let summary = summary(for: steps)
		guard let duration, duration >= 1 else { return summary }
		return "\(summary) · \(ActivityTurn.format(duration))"
	}

	/// What a screen reader says for the collapsed line: "Looked up 2 things, 41 seconds, collapsed".
	public static func finishedSpoken(
		steps: [ActivityStep], duration: TimeInterval? = nil, expanded: Bool
	) -> String {
		let summary = summary(for: steps)
		guard let duration, duration >= 1 else {
			return expanded
				? L10n.tr("{{summary}}, expanded", ["summary": summary])
				: L10n.tr("{{summary}}, collapsed", ["summary": summary])
		}
		let seconds = Int(duration.rounded())
		let time: String
		if seconds < 60 {
			time = spokenSeconds(seconds)
		} else {
			let m = seconds / 60, r = seconds % 60
			let minutes =
				m == 1 ? L10n.tr("1 minute") : L10n.tr("{{count}} minutes", ["count": String(m)])
			time = r > 0 ? "\(minutes) \(spokenSeconds(r))" : minutes
		}
		return expanded
			? L10n.tr("{{summary}}, {{time}}, expanded", ["summary": summary, "time": time])
			: L10n.tr("{{summary}}, {{time}}, collapsed", ["summary": summary, "time": time])
	}

	private static func spokenSeconds(_ n: Int) -> String {
		n == 1 ? L10n.tr("1 second") : L10n.tr("{{count}} seconds", ["count": String(n)])
	}

	/// What the tool steps of a turn add up to, in plain words, counted from the tools that really ran
	/// and worded like the web line: "Looked up 2 things", "Looked something up, read a file". Kinds come
	/// in a fixed order (lookups first) and join with a comma. Three or more kinds read "Used 7
	/// tools". A turn that only thought or wrote reads "Worked".
	public static func summary(for steps: [ActivityStep]) -> String {
		var counts: [SummaryKind: Int] = [:]
		for step in steps where step.kind == .toolUse {
			guard let kind = summaryKind(of: step) else { continue }
			counts[kind, default: 0] += 1
		}
		let parts = SummaryKind.allCases.compactMap { kind -> String? in
			guard let n = counts[kind], n > 0 else { return nil }
			switch kind {
			case .lookup:
				return n == 1 ? L10n.tr("looked something up") : L10n.tr("looked up {{count}} things", ["count": String(n)])
			case .read: return n == 1 ? L10n.tr("read a file") : L10n.tr("read {{count}} files", ["count": String(n)])
			case .edit:
				return n == 1 ? L10n.tr("edited a file") : L10n.tr("edited {{count}} files", ["count": String(n)])
			case .save:
				return n == 1 ? L10n.tr("saved a change") : L10n.tr("saved {{count}} changes", ["count": String(n)])
			case .web: return L10n.tr("searched the web")
			case .run:
				return n == 1 ? L10n.tr("ran a command") : L10n.tr("ran {{count}} commands", ["count": String(n)])
			case .other: return n == 1 ? L10n.tr("used a tool") : L10n.tr("used {{count}} tools", ["count": String(n)])
			}
		}
		switch parts.count {
		case 0: return L10n.tr("Worked")
		case 1: return parts[0].capitalizedFirst
		case 2: return "\(parts[0].capitalizedFirst), \(parts[1])"
		default:
			let total = counts.values.reduce(0, +)
			return L10n.tr("Used {{count}} tools", ["count": String(total)])
		}
	}

	/// The small icon at the head of the finished line: the one the first counted step draws in the
	/// list, or a quiet bubble when the turn only thought or wrote.
	public static func summarySymbol(for steps: [ActivityStep]) -> String {
		guard let first = steps.first(where: { $0.kind == .toolUse && summaryKind(of: $0) != nil }) else {
			return "ellipsis.bubble"
		}
		return symbol(for: first)
	}

	/// The order the kinds are named in, the same as on the web line.
	private enum SummaryKind: CaseIterable { case lookup, read, edit, save, web, run, other }

	/// Replies and questions are not counted: they are the answer, not work behind it.
	private static func summaryKind(of step: ActivityStep) -> SummaryKind? {
		guard let tool = step.tool else {
			switch step.category {
			case .read: return .read
			case .edit: return .edit
			case .run: return .run
			case .search: return .lookup
			case .web: return .web
			case .create: return .save
			case .reply: return nil
			case .delegate, .other, .none: return .other
			}
		}
		switch tool {
		case "post_conversation_message", "ask_user_question": return nil
		case "Read", "LS": return .read
		case "Edit", "MultiEdit", "Write", "NotebookEdit": return .edit
		case "Bash", "BashOutput": return .run
		case "WebSearch", "WebFetch": return .web
		case "Glob", "Grep", "ToolSearch": return .lookup
		default:
			if tool.hasPrefix("get_") || tool.hasPrefix("list_") || tool.hasPrefix("search_") { return .lookup }
			if tool.hasPrefix("create_") || tool.hasPrefix("update_") { return .save }
			return .other
		}
	}

	/// The Steps toggle on a failed card: "Steps · 3".
	public static func stepsLabel(stepCount: Int) -> String { L10n.tr("Steps · {{count}}", ["count": String(stepCount)]) }

	public static func failedLine(agent: String) -> String { L10n.tr("{{agent}} couldn’t finish.", ["agent": agent]) }

	/// Why a turn failed: the failure record's first line, else the fixed sentence.
	public static func failedReason(_ turn: ActivityTurn) -> String {
		guard let text = turn.result?.text, turn.result?.isError == true else { return couldNotStart }
		let line = ToolLabel.shorten(text, 120)
		return line.isEmpty ? couldNotStart : line
	}

	public static func stoppedLine(agent: String) -> String { L10n.tr("You stopped {{agent}}.", ["agent": agent]) }
}

extension String {
	fileprivate var capitalizedFirst: String { prefix(1).uppercased() + String(dropFirst()) }
}
