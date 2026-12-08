import Foundation
import Testing

@testable import MaskinCore

private func tool(_ name: String, running: Bool = false, category: ToolCategory? = nil) -> ActivityStep {
	ActivityStep(
		id: name, kind: .toolUse, label: "Using \(name)", status: running ? .running : .completed,
		category: category, tool: name)
}

private func thinking(running: Bool = false) -> ActivityStep {
	ActivityStep(id: "t", kind: .thinking, label: "Thinking…", status: running ? .running : .completed)
}

@Suite("PlainActivity")
struct PlainActivityTests {
	@Test("a turn with no steps reads Working, the fallback")
	func fallback() {
		#expect(PlainActivity.stateLine(for: []) == "Working")
	}

	@Test("the newest step names the state, in plain verbs")
	func stateLines() {
		#expect(PlainActivity.stateLine(for: [tool("Read")]) == "Reading files")
		#expect(PlainActivity.stateLine(for: [tool("Grep")]) == "Looking through files")
		#expect(PlainActivity.stateLine(for: [tool("Edit")]) == "Editing files")
		#expect(PlainActivity.stateLine(for: [tool("WebSearch")]) == "Searching the web")
		#expect(PlainActivity.stateLine(for: [tool("get_objects")]) == "Looking things up")
		#expect(PlainActivity.stateLine(for: [tool("update_objects")]) == "Saving changes")
		#expect(PlainActivity.stateLine(for: [tool("list_triggers")]) == "Checking triggers")
		#expect(PlainActivity.stateLine(for: [tool("post_conversation_message")]) == "Writing a reply")
		#expect(PlainActivity.stateLine(for: [tool("TodoWrite")]) == "Planning")
	}

	@Test("a thinking step on top reads Thinking, not an older tool")
	func thinkingOnTop() {
		#expect(PlainActivity.stateLine(for: [tool("Read"), thinking(running: true)]) == "Thinking")
	}

	@Test("a shell command never speaks: the step before it does")
	func bashIsSkipped() {
		#expect(PlainActivity.stateLine(for: [tool("Read"), tool("Bash", running: true)]) == "Reading files")
		#expect(PlainActivity.stateLine(for: [tool("Bash", running: true)]) == "Working")
	}

	@Test("a tool with no plain line reads Using and its own name")
	func unknownTool() {
		#expect(PlainActivity.stateLine(for: [tool("frobnicate_widgets")]) == "Using frobnicate_widgets")
		#expect(
			PlainActivity.stateLine(for: [tool("mcp__github-sindre-ai__get_me2")]) == "Using github-sindre-ai get_me2")
	}

	@Test("a connected service's tool names the service first")
	func serviceTool() {
		#expect(PlainActivity.toolName("mcp__github-sindre-ai__search_code") == "github-sindre-ai search_code")
		#expect(PlainActivity.toolName("list_objects") == "list_objects")
		#expect(PlainActivity.toolName("mcp__oddname") == "mcp__oddname")
	}

	@Test("a Steps row with no plain sentence reads Used, the tool name beside it says the rest")
	func rowSentences() {
		#expect(PlainActivity.rowSentence(for: tool("desktop_click")) == "Used")
		#expect(PlainActivity.rowSentence(for: tool("list_objects")) == "Looked things up")
		let bare = ActivityStep(id: "x", kind: .toolUse, label: "Using a tool", status: .completed)
		#expect(PlainActivity.rowSentence(for: bare) == "Used a tool")
	}

	@Test("a Steps row is read as the sentence, the tool and where it stands")
	func rowSpoken() {
		#expect(
			PlainActivity.rowSpoken(for: tool("list_objects"), state: "done") == "Looked things up, list_objects, done")
		#expect(PlainActivity.rowSpoken(for: tool("create_chat"), state: "done") == "Saved changes, create_chat, done")
	}

	@Test("a step with no tool name (older trace) reads Working")
	func noToolName() {
		let step = ActivityStep(id: "x", kind: .toolUse, label: "Read A.swift", status: .running, category: .read)
		#expect(PlainActivity.stateLine(for: [step]) == "Working")
	}

	@Test("an ask step is recognised, any other is not")
	func ask() {
		#expect(PlainActivity.isAsk(tool("ask_user_question")))
		#expect(!PlainActivity.isAsk(tool("Read")))
		#expect(!PlainActivity.isAsk(nil))
		#expect(PlainActivity.stateLine(for: [tool("ask_user_question", running: true)]) == "Waiting for your answer")
	}

	@Test("every row is a sentence from the copy list, with no raw tool name")
	func sentences() {
		#expect(PlainActivity.sentence(for: thinking()) == "Thought")
		#expect(PlainActivity.sentence(for: tool("Read")) == "Read a file")
		#expect(PlainActivity.sentence(for: tool("Edit")) == "Edited a file")
		#expect(PlainActivity.sentence(for: tool("Bash")) == "Ran a command")
		#expect(PlainActivity.sentence(for: tool("WebFetch")) == "Searched the web")
		#expect(PlainActivity.sentence(for: tool("get_objects")) == "Looked things up")
		#expect(PlainActivity.sentence(for: tool("create_objects")) == "Saved changes")
		#expect(PlainActivity.sentence(for: tool("ask_user_question")) == "Asked you a question")
		#expect(PlainActivity.sentence(for: tool("post_conversation_message")) == "Wrote a reply")
		#expect(PlainActivity.sentence(for: tool("desktop_click")) == "Used a tool")
		let text = ActivityStep(id: "w", kind: .text, label: "Here is the answer")
		#expect(PlainActivity.sentence(for: text) == "Wrote a reply")
	}

	@Test("a step with no tool name falls back to its category")
	func sentenceFromCategory() {
		let step = ActivityStep(id: "c", kind: .toolUse, label: "Read A.swift", category: .read)
		#expect(PlainActivity.sentence(for: step) == "Read a file")
		let bare = ActivityStep(id: "d", kind: .toolUse, label: "Used x")
		#expect(PlainActivity.sentence(for: bare) == "Used a tool")
	}

	@Test("the finished line says what was done in plain words, then the time")
	func finished() {
		let twoThings = [thinking(), tool("list_objects"), tool("search_objects"), tool("post_conversation_message")]
		#expect(PlainActivity.summary(for: twoThings) == "Looked up 2 things")
		#expect(PlainActivity.finishedLine(steps: twoThings, duration: 41) == "Looked up 2 things · 41s")
		#expect(PlainActivity.finishedLine(steps: twoThings) == "Looked up 2 things")
		#expect(PlainActivity.finishedLine(steps: [tool("list_objects")], duration: 65) == "Looked something up · 1m 5s")
		#expect(PlainActivity.finishedLine(steps: twoThings, duration: 0.4) == "Looked up 2 things")
		#expect(
			PlainActivity.finishedSpoken(steps: twoThings, duration: 41, expanded: false)
				== "Looked up 2 things, 41 seconds, collapsed")
		#expect(PlainActivity.finishedSpoken(steps: twoThings, expanded: true) == "Looked up 2 things, expanded")
		#expect(PlainActivity.stepsLabel(stepCount: 3) == "Steps · 3")
	}

	@Test("lookups are things, and two kinds read like the web line, lookups first")
	func summaryKinds() {
		#expect(PlainActivity.summary(for: [tool("get_objects"), tool("list_objects")]) == "Looked up 2 things")
		#expect(PlainActivity.summary(for: [tool("Read"), tool("list_objects")]) == "Looked something up, read a file")
		#expect(PlainActivity.summary(for: [tool("Read"), tool("Read"), tool("Edit")]) == "Read 2 files, edited a file")
		#expect(PlainActivity.summary(for: [tool("WebSearch"), tool("WebFetch")]) == "Searched the web")
		#expect(PlainActivity.summary(for: [tool("create_objects")]) == "Saved a change")
		#expect(PlainActivity.summary(for: [tool("Bash")]) == "Ran a command")
		#expect(PlainActivity.summary(for: [tool("desktop_click"), tool("desktop_type")]) == "Used 2 tools")
	}

	@Test("three kinds of work read as one count, and a turn that only thought reads Worked")
	func summaryCaps() {
		let many = [tool("list_objects"), tool("Read"), tool("Edit"), tool("Bash"), tool("list_actors")]
		#expect(PlainActivity.summary(for: many) == "Used 5 tools")
		#expect(PlainActivity.summary(for: [thinking()]) == "Worked")
		#expect(PlainActivity.summary(for: [tool("ask_user_question")]) == "Worked")
		#expect(PlainActivity.finishedLine(steps: [thinking()], duration: 12) == "Worked · 12s")
	}

	@Test("the line's icon follows the first counted step, and a quiet bubble when none counts")
	func summarySymbol() {
		#expect(PlainActivity.summarySymbol(for: [thinking(), tool("list_objects")]) == "magnifyingglass")
		#expect(PlainActivity.summarySymbol(for: [thinking()]) == "ellipsis.bubble")
	}

	@Test("a failed turn gives its record's first line, else the fixed sentence")
	func failedReason() {
		var turn = ActivityTurn(sessionID: "s", messageID: 1, status: .failed)
		#expect(PlainActivity.failedReason(turn) == "The session could not be started.")
		turn.result = ActivityResult(text: "Out of credits\nsecond line", isError: true)
		#expect(PlainActivity.failedReason(turn) == "Out of credits")
		#expect(PlainActivity.failedLine(agent: "Forge") == "Forge couldn’t finish.")
		#expect(PlainActivity.stoppedLine(agent: "Forge") == "You stopped Forge.")
	}

	@Test("the log parser keeps the tool name without its server prefix")
	func parserKeepsToolName() {
		func row(_ id: Int, _ json: String) -> SessionLogRow {
			SessionLogRow(id: id, stream: "stdout", content: json, createdAt: Date(timeIntervalSince1970: Double(id)))
		}
		let turns = ActivityLogParser.turns(
			from: [
				row(1, #"{"type":"user","maskin_message_id":1,"message":{"content":"hi"}}"#),
				row(2, #"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"mcp__maskin__ask_user_question","input":{}}]}}"#),
			], sessionID: "s")
		#expect(turns.first?.steps.first?.tool == "ask_user_question")
		#expect(PlainActivity.isAsk(turns.first?.steps.first))
	}

	@Test("a step cached before the tool field existed still decodes")
	func oldCacheDecodes() throws {
		let json = #"{"id":"1-0","kind":"tool_use","label":"Read A.swift","status":"completed"}"#
		let step = try JSONDecoder().decode(ActivityStep.self, from: Data(json.utf8))
		#expect(step.tool == nil)
	}
}
