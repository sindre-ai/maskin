import Testing

@testable import MaskinCore

@Suite("ListSearch")
struct ListSearchTests {
	private let catalog = [
		ListSearchSection(
			id: "show", title: "Show",
			values: [("unread", "Unread"), ("working", "Working"), ("later", "Later")]),
		ListSearchSection(
			id: "with", title: "With",
			people: [SearchPerson(id: "b", name: "Strategist", isAgent: true), SearchPerson(id: "a", name: "Ada")]),
	]

	@Test func noAtMeansNoMenu() {
		#expect(ListSearchMenu.make(for: "launch", catalog: catalog, picked: []) == nil)
	}

	@Test func bareAtListsEverySection() throws {
		let menu = try #require(ListSearchMenu.make(for: "@", catalog: catalog, picked: []))
		#expect(menu.map(\.title) == ["Show", "With"])
		#expect(menu[1].options.map(\.title) == ["Ada", "Strategist"])
	}

	@Test func lettersNarrowByWordStart() throws {
		let menu = try #require(ListSearchMenu.make(for: "@un", catalog: catalog, picked: []))
		#expect(menu[0].options.map(\.title) == ["Unread"])
		#expect(menu[1].options.isEmpty)
		#expect(menu[1].emptyLine == "Nothing in with starts with \u{201C}@un\u{201D}.")
	}

	@Test func pickedValuesAreLeftOut() throws {
		let picked = [ListSearchPill(sectionID: "show", valueID: "unread", title: "Show: Unread")]
		let menu = try #require(ListSearchMenu.make(for: "@", catalog: catalog, picked: picked))
		#expect(menu[0].options.map(\.valueID) == ["working", "later"])
	}

	@Test func pillTitles() {
		let option = catalog[0].options[0]
		#expect(option.pill.title == "Show: Unread")
		#expect(catalog[1].options[0].pill.title == "Ada")
	}

	@Test func countLine() {
		#expect(ListSearchCopy.countLine(kind: .chats, shown: 5, total: 5, narrowed: false) == "5 chats")
		#expect(ListSearchCopy.countLine(kind: .items, shown: 2, total: 6, narrowed: true) == "2 of 6 items")
		#expect(ListSearchCopy.countLine(kind: .flows, shown: 1, total: 1, narrowed: false) == "1 flow")
	}

	@Test func emptyAndHandoffCopy() {
		#expect(ListSearchCopy.emptyTitle(kind: .agents, words: "xy") == "No agents match \u{201C}xy\u{201D}")
		#expect(ListSearchCopy.emptyTitle(kind: .agents, words: " ") == "No agents match these filters")
		#expect(ListSearchCopy.handoffTitle(words: "xy") == "Search everything for \u{201C}xy\u{201D}")
		#expect(ListSearchCopy.handoffTitle(words: "") == "Search everything")
	}
}

@Suite("ChatListSearchQuery")
struct ChatListSearchQueryTests {
	private func pill(_ section: String, _ value: String, _ title: String) -> ListSearchPill {
		ListSearchPill(sectionID: section, valueID: value, title: title)
	}

	@Test func aChipAloneLeavesTheGroupedList() {
		#expect(ChatListSearchQuery.compose(words: "", pills: [pill("show", "unread", "Show: Unread")]) == "")
	}

	@Test func wordsAndPillsBecomeOperators() {
		let pills = [pill("show", "unread", "Show: Unread"), pill("with", "x", "Ada Lovelace"), pill("team", "Sales", "Team: Sales")]
		#expect(
			ChatListSearchQuery.compose(words: " launch ", pills: pills)
				== "launch is:unread with:\"Ada Lovelace\" team:\"Sales\"")
	}

	@Test func aPersonAloneSearches() {
		#expect(ChatListSearchQuery.compose(words: "", pills: [pill("with", "x", "Ada")]) == "with:\"Ada\"")
	}

	@Test func archivedAloneSearches() {
		#expect(ChatListSearchQuery.compose(words: "", pills: [pill("show", "archived", "Show: Archived")]) == "is:archived")
	}
}

@Suite("ChatListSearchQuery words")
struct ChatListSearchQueryWordsTests {
	@Test func filterWordsAreTakenOut() {
		#expect(ChatListSearchQuery.words(in: "launch is:unread with:\"Ada Lovelace\" team:\"Sales\" now") == "launch now")
		#expect(ChatListSearchQuery.words(in: "with:\"Ada\"") == "")
	}
}
