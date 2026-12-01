import Testing

@testable import MaskinCore

@Suite("PickerSections")
struct PickerSectionsTests {
	private let dev = MentionPerson(id: "dev", name: "Developer", kind: .agent)
	private let rev = MentionPerson(id: "rev", name: "Code Reviewer", kind: .agent)
	private let sam = MentionPerson(id: "sam", name: "Sam", kind: .human)

	@Test("with nothing typed, people in the chat come first under their own heading")
	func sectioned() {
		let sections = PickerSections.mentions([dev, rev, sam], inConversation: ["rev"], query: "")
		#expect(sections.map(\.title) == ["In this chat", "Everyone"])
		#expect(sections[0].people.map(\.id) == ["rev"])
		#expect(sections[1].people.map(\.id) == ["dev", "sam"])
	}

	@Test("typing collapses the sections into one ranked list")
	func typing() {
		let sections = PickerSections.mentions([dev, rev], inConversation: ["rev"], query: "d")
		#expect(sections == [MentionSection(title: nil, people: [dev, rev])])
	}

	@Test("a single group gets no heading")
	func oneGroup() {
		#expect(
			PickerSections.mentions([dev, sam], inConversation: [], query: "")
				== [MentionSection(title: nil, people: [dev, sam])])
		#expect(
			PickerSections.mentions([dev, sam], inConversation: ["dev", "sam"], query: "")
				== [MentionSection(title: nil, people: [dev, sam])])
	}

	@Test("nobody means no sections")
	func nobody() {
		#expect(PickerSections.mentions([], inConversation: ["dev"], query: "x").isEmpty)
	}

	@Test("the empty lines name the query")
	func emptyCopy() {
		#expect(PickerSections.noMentionMatch(query: "xyz") == "No one matches \u{201C}xyz\u{201D}")
		#expect(PickerSections.noMentionMatch(query: "") == "No one to mention")
		#expect(PickerSections.noEmojiMatch(query: "zz") == "No emoji matches \u{201C}zz\u{201D}")
		#expect(PickerSections.noEmojiMatch(query: "") == "No emoji")
	}
}
