import Testing

@testable import MaskinCore

@Suite("ReplyCue")
struct ReplyCueTests {
	private let me = ChatParticipant(id: "me", name: "Sam", kind: .human)
	private let dev = ChatParticipant(id: "dev", name: "Developer", kind: .agent)
	private let rev = ChatParticipant(id: "rev", name: "Code Reviewer", kind: .agent)
	private let pat = ChatParticipant(id: "pat", name: "Pat", kind: .human)

	private func line(
		_ people: [ChatParticipant], tagged: [ChatMention] = [], lastOther: ReplyCue.Speaker? = nil,
		first: Bool = false, complete: Bool = true
	) -> String? {
		ReplyCue.line(
			selfID: "me", participants: people, tagged: tagged, lastOther: lastOther, isFirstMessage: first,
			historyComplete: complete)
	}

	@Test("a chat with one agent says that agent will reply")
	func oneToOne() {
		#expect(line([me, dev]) == "Developer will reply")
	}

	@Test("a chat with no agent says nobody will reply and how to fix it")
	func noAgent() {
		#expect(line([me, pat]) == ReplyCue.nobody)
	}

	@Test("tagged agents are exactly who replies, up to two by name and then a count")
	func tagged() {
		let tagDev = ChatMention(id: "dev", name: "Developer", kind: .agent)
		let tagRev = ChatMention(id: "rev", name: "Code Reviewer", kind: .agent)
		let tagPat = ChatMention(id: "pat", name: "Pat", kind: .human)
		#expect(line([me, dev, rev, pat], tagged: [tagDev]) == "Developer will reply")
		#expect(line([me, dev, rev, pat], tagged: [tagDev, tagRev]) == "Developer and Code Reviewer will reply")
		#expect(line([me, dev, rev, pat], tagged: [tagDev, tagPat]) == "Developer will reply", "people tagged beside an agent are ignored")
		let tagSales = ChatMention(id: "sales", name: "Sales", kind: .agent)
		#expect(line([me, dev, rev, pat], tagged: [tagDev, tagRev, tagSales]) == "3 agents will reply")
	}

	@Test("only people tagged: no agent replies")
	func onlyPeople() {
		let tagPat = ChatMention(id: "pat", name: "Pat", kind: .human)
		#expect(line([me, dev, rev, pat], tagged: [tagPat]) == ReplyCue.onlyPeopleTagged)
	}

	@Test("a tagged agent who is not in the chat yet is added before the rule runs")
	func joining() {
		let tagRev = ChatMention(id: "rev", name: "Code Reviewer", kind: .agent)
		#expect(line([me, dev], tagged: [tagRev]) == "Code Reviewer will reply")
	}

	@Test("a group chat with no tag: the last writer replies when it is an agent still in the chat")
	func lastSpeaker() {
		let people = [me, dev, rev, pat]
		#expect(line(people, lastOther: .init(id: "rev", kind: .agent)) == "Code Reviewer will reply")
		#expect(line(people, lastOther: .init(id: "pat", kind: .human)) == ReplyCue.nobody)
		#expect(line(people, lastOther: .init(id: "gone", kind: .agent)) == ReplyCue.nobody)
		#expect(line(people, lastOther: nil) == ReplyCue.nobody)
	}

	@Test("a group chat's first message goes to the lone agent, and to nobody when there are two")
	func firstMessage() {
		#expect(line([me, dev, pat], first: true) == "Developer will reply")
		#expect(line([me, dev, rev, pat], first: true) == ReplyCue.nobody)
	}

	@Test("while older pages are not loaded the line says nothing rather than guess")
	func historyLoading() {
		#expect(line([me, dev, rev, pat], lastOther: nil, complete: false) == nil)
	}

	@Test("before the chat's people have loaded the line says nothing, not a false warning")
	func peopleLoading() {
		#expect(line([], first: true) == nil)
		#expect(line([], lastOther: nil, complete: true) == nil)
	}
}
