import Foundation
import Testing

@testable import MaskinCore

@Suite("SearchFilters")
struct SearchFiltersTests {
	private let now = Date(timeIntervalSince1970: 1_800_000_000)

	@Test("nothing set is the default and counts as no filter")
	func defaults() {
		let filters = SearchFilters()
		#expect(filters.isDefault)
		#expect(filters.activeCount == 0)
		#expect(filters.updatedAfter(now: now) == nil)
	}

	@Test("each status, the time window and the order count once")
	func count() {
		let filters = SearchFilters(statuses: [.needsYou, .done], updated: .week, sort: .az)
		#expect(filters.activeCount == 4)
	}

	@Test("the time windows reach back a day, a week and a month")
	func windows() {
		#expect(SearchUpdated.any.cutoff(from: now) == nil)
		#expect(SearchUpdated.day.cutoff(from: now) == now.addingTimeInterval(-86_400))
		#expect(SearchUpdated.week.cutoff(from: now) == now.addingTimeInterval(-7 * 86_400))
		#expect(SearchUpdated.month.cutoff(from: now) == now.addingTimeInterval(-30 * 86_400))
	}

	@Test("the server gets the cutoff as an ISO time")
	func isoCutoff() throws {
		let text = try #require(SearchFilters(updated: .day).updatedAfter(now: now))
		#expect(ISO8601DateFormatter().date(from: text) == now.addingTimeInterval(-86_400))
	}

	@Test("the sheet words match the web")
	func words() {
		#expect(SearchStatus.allCases.map(\.title) == ["Needs you", "In progress", "New", "Done", "Archived"])
		#expect(SearchUpdated.allCases.map(\.title) == ["Any time", "Past day", "Past week", "Past month"])
		#expect(SearchSort.allCases.map(\.title) == ["Relevance", "Recently updated", "A to Z"])
		#expect(SearchSort.allCases.map(\.rawValue) == ["rel", "recent", "az"])
	}

	@Test("files have no status, so a status choice hides them; the window and order still apply")
	func files() {
		let old = SearchResult(kind: .file, entityId: "f1", title: "b.md", updatedAt: now.addingTimeInterval(-10 * 86_400))
		let fresh = SearchResult(kind: .file, entityId: "f2", title: "a.md", updatedAt: now.addingTimeInterval(-3_600))
		let undated = SearchResult(kind: .file, entityId: "f3", title: "c.md")
		let all = [old, fresh, undated]

		#expect(SearchFilters(statuses: [.done]).applying(toFiles: all, now: now).isEmpty)
		#expect(SearchFilters().applying(toFiles: all, now: now) == all)
		#expect(SearchFilters(updated: .day).applying(toFiles: all, now: now) == [fresh])
		#expect(SearchFilters(updated: .week).applying(toFiles: all, now: now) == [fresh])
		#expect(SearchFilters(sort: .az).applying(toFiles: all, now: now).map(\.entityId) == ["f2", "f1", "f3"])
		#expect(SearchFilters(sort: .recent).applying(toFiles: all, now: now).map(\.entityId) == ["f2", "f1", "f3"])
	}
}

@Suite("SearchAtMenu")
struct SearchAtMenuTests {
	private let sigrid = SearchPerson(id: "h-sig", name: "Sigrid Larsen")
	private let chief = SearchPerson(id: "a-cos", name: "Chief of Staff", isAgent: true)

	@Test("no @ word at the end means no menu")
	func none() {
		#expect(SearchAtMenu.make(for: "plain words", people: [sigrid], excluding: []) == nil)
		#expect(SearchAtMenu.make(for: "mail@example.com", people: [sigrid], excluding: []) == nil)
	}

	@Test("a bare @ lists the seven groups in the web's order with their aliases, and everyone")
	func bare() throws {
		let menu = try #require(SearchAtMenu.make(for: "@", people: [sigrid, chief], excluding: []))
		#expect(menu.typeOptions.map(\.title) == ["Chats", "Flows", "Agents", "People", "Items", "Automations", "Files"])
		#expect(
			menu.typeOptions.map(\.alias)
				== ["@chat", "@flow", "@agent", "@person", "@item", "@automation", "@file"])
		#expect(menu.typeOptions.first { $0.title == "Items" }?.hint == "Bets, tasks, insights")
		#expect(menu.people == [chief, sigrid])
		#expect(menu.typeEmptyLine == nil)
		#expect(menu.peopleEmptyLine == nil)
	}

	@Test("what follows the @ filters by the start of a word, in the title or the alias")
	func filters() throws {
		let ch = try #require(SearchAtMenu.make(for: "@ch", people: [sigrid, chief], excluding: []))
		#expect(ch.typeOptions.map(\.title) == ["Chats"])
		#expect(ch.people == [chief])
		let person = try #require(SearchAtMenu.make(for: "@person", people: [], excluding: []))
		#expect(person.typeOptions.map(\.title) == ["People"])
	}

	@Test("item types appear only once the letters start them")
	func itemTypes() throws {
		let bare = try #require(SearchAtMenu.make(for: "@", people: [], excluding: []))
		#expect(!bare.typeOptions.contains { $0.pick == .itemType("bet") })
		let be = try #require(SearchAtMenu.make(for: "@be", people: [], excluding: []))
		#expect(be.typeOptions.map(\.title) == ["Bets"])
		#expect(be.typeOptions.first?.alias == "@bet")
		let i = try #require(SearchAtMenu.make(for: "@i", people: [], excluding: []))
		#expect(i.typeOptions.map(\.title) == ["Items", "Insights"])
	}

	@Test("an empty section shows one muted line")
	func emptyLines() throws {
		let menu = try #require(SearchAtMenu.make(for: "@xy", people: [sigrid], excluding: []))
		#expect(menu.typeOptions.isEmpty)
		#expect(menu.typeEmptyLine == "No type starts with \u{201C}@xy\u{201D}.")
		#expect(menu.peopleEmptyLine == "Nobody named \u{201C}xy\u{201D}.")
	}

	@Test("groups and people already picked are not offered again")
	func excludesPicked() throws {
		let menu = try #require(
			SearchAtMenu.make(for: "@", people: [sigrid, chief], excluding: [sigrid], scopes: [.team]))
		#expect(!menu.typeOptions.contains { $0.pick == .scope(.team) })
		#expect(menu.people == [chief])
	}

	@Test("pill titles read Type: Chats, Type: Bets or the name")
	func tokenTitles() {
		#expect(SearchToken.scope(.team).title == "Type: Chats")
		#expect(SearchToken.itemType("bet").title == "Type: Bets")
		#expect(SearchToken.person(sigrid).title == "Sigrid Larsen")
	}
}

@MainActor
@Suite("SearchStore filters and pills")
struct SearchStoreFiltersTests {
	private let sigrid = SearchPerson(id: "h-sig", name: "Sigrid Larsen")

	private func make(_ remote: FakeSearchRemote) -> SearchStore {
		let defaults = UserDefaults(suiteName: "search-filters-\(UUID().uuidString)")!
		return SearchStore(
			remote: remote, recents: SearchRecents(defaults: defaults), workspaceId: { "ws-1" },
			debounce: .milliseconds(10), currentActorId: { "me" })
	}

	private func seeded() async -> FakeSearchRemote {
		let remote = FakeSearchRemote()
		await remote.setServer { _ in [chat("c1", "Launch plan"), object("o1", "Launch brief"), agent("a1", "Launcher")] }
		await remote.setFiles { _ in [file("f1", "launch.md")] }
		return remote
	}

	@Test("picking a type from the @ menu makes a pill, drops the @ word and narrows the rows")
	func pickType() async throws {
		let store = make(await seeded())
		store.setQuery("launch @ch")
		let menu = try #require(store.atMenu)
		let option = try #require(menu.typeOptions.first)
		store.pick(option)
		await store.settle()
		#expect(store.query == "launch")
		#expect(store.tokens == [.scope(.team)])
		#expect(store.rows.map(\.entityId) == ["c1"])
	}

	@Test("an item type pill narrows to that type, and removing the pill widens it again")
	func itemTypePill() async throws {
		let store = make(await seeded())
		store.setQuery("launch @task")
		await store.settle()
		let option = try #require(store.atMenu?.typeOptions.first { $0.pick == .itemType("task") })
		store.pick(option)
		await store.settle()
		#expect(store.tokens == [.itemType("task")])
		#expect(store.rows.map(\.entityId) == ["o1"])
		store.setTokens([])
		await store.settle()
		#expect(store.tokens.isEmpty)
		#expect(store.rows.count == 4)
	}

	@Test("removing a pill from the field (Backspace) takes only that pill away")
	func backspace() async throws {
		let store = make(await seeded())
		store.setQuery("launch")
		store.toggle(.team)
		store.toggle(.agents)
		#expect(store.tokens == [.scope(.team), .scope(.agents)])
		store.setTokens([.scope(.team)])
		#expect(store.scopes == [.team])
	}

	@Test("the button counts groups, statuses, the window and the order; Reset clears them")
	func countAndReset() async {
		let store = make(await seeded())
		store.toggle(.team)
		store.filters = SearchFilters(statuses: [.done], updated: .week, sort: .az)
		#expect(store.activeFilterCount == 4)
		store.resetFilters()
		#expect(store.activeFilterCount == 0)
		#expect(store.filters.isDefault)
		#expect(store.scopes.isEmpty)
	}

	@Test("a status choice leaves the files out")
	func statusHidesFiles() async {
		let store = make(await seeded())
		store.setQuery("launch")
		await store.settle()
		#expect(store.allResults.contains { $0.kind == .file })
		store.filters.statuses = [.done]
		await store.settle()
		#expect(!store.allResults.contains { $0.kind == .file })
	}
}
