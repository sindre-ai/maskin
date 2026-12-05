import Foundation

/// The plain words of the activity card: one state line while an agent
/// works, one sentence per step, and the finished line. The wording matches the web's
/// `plain-activity` and the card spec (Copy). A step row names its tool beside the sentence, and the
/// state line says "Using <tool>" for a tool with no plain line (spec "Four fixes", 2 Dec).
public enum PlainActivity {
	public static let working = "Working"
	public static let thinking = "Thinking"
	public static let waitingForAnswer = "Waiting for your answer"
	public static let couldNotStart = "The session could not be started."
	public static let sendAnother = "Send another message to continue."

	// MARK: - State line

	/// Tools whose plain name can't be guessed from the verb in front of them.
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
		case .text: return "Writing a reply"
		case .error: return working
		case .thinking: return nil
		case .toolUse:
			guard let tool = step.tool else { return working }
			if tool.lowercased() == "bash" || tool.lowercased() == "bashoutput" { return nil }
			if let exact = toolLines[tool] { return exact }
			return verbLines.first { tool.hasPrefix($0.prefix) }?.line ?? "Using \(toolName(tool))"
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
		let plain = sentence(for: step)
		return plain == "Used a tool" && step.tool != nil ? "Used" : plain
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
		switch sentence(for: step) {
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
	/// 2 lists · 41s". A turn with no known duration shows the summary alone.
	public static func finishedLine(steps: [ActivityStep], duration: TimeInterval? = nil) -> String {
		let summary = summary(for: steps)
		guard let duration, duration >= 1 else { return summary }
		return "\(summary) · \(ActivityTurn.format(duration))"
	}

	/// What a screen reader says for the collapsed line: "Looked up 2 lists, 41 seconds, collapsed".
	public static func finishedSpoken(
		steps: [ActivityStep], duration: TimeInterval? = nil, expanded: Bool
	) -> String {
		let state = expanded ? "expanded" : "collapsed"
		let summary = summary(for: steps)
		guard let duration, duration >= 1 else { return "\(summary), \(state)" }
		let seconds = Int(duration.rounded())
		let time: String
		if seconds < 60 {
			time = "\(seconds) \(seconds == 1 ? "second" : "seconds")"
		} else {
			let m = seconds / 60, r = seconds % 60
			time = "\(m) \(m == 1 ? "minute" : "minutes")" + (r > 0 ? " \(r) \(r == 1 ? "second" : "seconds")" : "")
		}
		return "\(summary), \(time), \(state)"
	}

	/// What the tool steps of a turn add up to, in plain words: "Looked up 2 lists", "Looked up 2 lists
	/// and read 1 file". Counted from the tools that really ran. Three or more kinds read "Used 7
	/// tools". A turn that only thought or wrote reads "Worked".
	public static func summary(for steps: [ActivityStep]) -> String {
		var order: [SummaryKind] = []
		var counts: [SummaryKind: Int] = [:]
		var listsOnly = true
		for step in steps where step.kind == .toolUse {
			guard let kind = summaryKind(of: step) else { continue }
			if !order.contains(kind) { order.append(kind) }
			counts[kind, default: 0] += 1
			if kind == .lookup, !isListTool(step.tool) { listsOnly = false }
		}
		let parts = order.map { kind -> String in
			let n = counts[kind] ?? 0
			switch kind {
			case .lookup: return "looked up \(n) \(plural(n, listsOnly ? "list" : "thing"))"
			case .read: return "read \(n) \(plural(n, "file"))"
			case .edit: return "edited \(n) \(plural(n, "file"))"
			case .run: return "ran \(n) \(plural(n, "command"))"
			case .web: return n == 1 ? "searched the web" : "searched the web \(n) times"
			case .save: return "saved \(n) \(plural(n, "change"))"
			case .other: return "used \(n) \(plural(n, "tool"))"
			}
		}
		switch parts.count {
		case 0: return "Worked"
		case 1: return parts[0].capitalizedFirst
		case 2: return "\(parts[0].capitalizedFirst) and \(parts[1])"
		default:
			let total = counts.values.reduce(0, +)
			return "Used \(total) tools"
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

	private enum SummaryKind: Hashable { case lookup, read, edit, run, web, save, other }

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

	private static func isListTool(_ tool: String?) -> Bool {
		guard let tool else { return false }
		return tool.hasPrefix("list_") || tool.hasPrefix("search_")
	}

	private static func plural(_ n: Int, _ word: String) -> String { n == 1 ? word : word + "s" }

	/// The Steps toggle on a failed card: "Steps · 3".
	public static func stepsLabel(stepCount: Int) -> String { "Steps · \(stepCount)" }

	public static func failedLine(agent: String) -> String { "\(agent) couldn’t finish." }

	/// Why a turn failed: the failure record's first line, else the fixed sentence.
	public static func failedReason(_ turn: ActivityTurn) -> String {
		guard let text = turn.result?.text, turn.result?.isError == true else { return couldNotStart }
		let line = ToolLabel.shorten(text, 120)
		return line.isEmpty ? couldNotStart : line
	}

	public static func stoppedLine(agent: String) -> String { "You stopped \(agent)." }
}

extension String {
	fileprivate var capitalizedFirst: String { prefix(1).uppercased() + String(dropFirst()) }
}
