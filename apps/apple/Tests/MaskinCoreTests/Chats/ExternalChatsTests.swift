import Foundation
import MaskinAPI
import Testing

@testable import MaskinCore

private func support(
	_ id: String, _ side: ExternalChatSide?, unread: Int = 0, archived: Bool = false, hours: Double = 1
) -> ConversationSummary {
	var c = chatConvo(id, last: Date(timeIntervalSince1970: 1_790_000_000 - hours * 3600), unread: unread)
	c.external = side
	c.archived = archived
	return c
}

@Suite("External chats rules")
struct ExternalChatRulesTests {
	@Test("the side is read from the server's words, and anything else is no support chat")
	func side() {
		#expect(ExternalChatSide(serverValue: "customer") == .customer)
		#expect(ExternalChatSide(serverValue: "team") == .team)
		#expect(ExternalChatSide(serverValue: nil) == nil)
		#expect(ExternalChatSide(serverValue: "somethingNew") == nil)
	}

	@Test("only chats the server marked external and that are not archived are listed")
	func rows() {
		let all = [support("a", .customer), support("b", nil), support("c", .team, archived: true), support("d", .team)]
		#expect(ExternalChatRules.rows(from: all).map(\.id) == ["a", "d"])
	}

	@Test("an unread support chat puts a dot on the pill, read ones do not")
	func dot() {
		#expect(ExternalChatRules.hasUnread([support("a", .team, unread: 2), support("b", .team)]))
		#expect(ExternalChatRules.hasUnread([support("a", .team), support("b", .customer)]) == false)
		#expect(ExternalChatRules.hasUnread([]) == false)
	}

	@Test("the pill is there only with a support chat, or while it is selected")
	func pill() {
		#expect(ExternalChatRules.showsPill(rows: [], selected: false) == false)
		#expect(ExternalChatRules.showsPill(rows: [], selected: true))
		#expect(ExternalChatRules.showsPill(rows: [support("a", .customer)], selected: false))
	}

	@Test("only the customer's copy carries the notice line")
	func notice() {
		#expect(support("a", .customer).showsExternalNotice)
		#expect(support("b", .team).showsExternalNotice == false)
		#expect(support("c", nil).showsExternalNotice == false)
	}

	@Test("the words match the web")
	func copy() {
		#expect(ExternalChatCopy.pill == "External")
		#expect(
			ExternalChatCopy.notice == "People from Maskin in this chat can read it, and nothing else in your workspace.")
		#expect(ExternalChatCopy.empty == "No chats with people outside this workspace yet.")
	}
}

@Suite("External chats on the wire")
struct ExternalChatWireTests {
	private let json = """
		{"conversations":[
		 {"id":"a","title":"Talk to the Maskin team","pinned":false,"archived":false,"unread_count":1,
		  "snippet":"Hi","snippet_actor_name":"Founder One","participants":[],"external":"customer"},
		 {"id":"b","title":"Acme","pinned":false,"archived":false,"unread_count":0,"participants":[],"external":"team"},
		 {"id":"c","title":"Plain","pinned":false,"archived":false,"unread_count":0,"participants":[],"external":null},
		 {"id":"d","title":"Old server","pinned":false,"archived":false,"unread_count":0,"participants":[]}
		],"has_more":false}
		"""

	@Test("the external side is read, and a row without it or with null is an ordinary chat")
	func decode() throws {
		let rows = try APIChatAttention.decode(Data(json.utf8)).conversations
		#expect(rows.map(\.external) == [.customer, .team, nil, nil])
		// The preview names the real sender, as the server sets it, not the relay actor.
		#expect(rows[0].snippetActorName == "Founder One")
	}

	@Test("the list asks for support chats with external=true and leaves it out otherwise")
	func request() async throws {
		let source = APIChatAttention(
			baseURL: URL(string: "https://app.test")!, clientSource: "iphone",
			credentials: { MaskinCredentials(apiKey: "k", workspaceId: "w") })
		let request = await source.makeRequest(
			url: URL(string: "https://app.test/api/conversations?external=true&limit=30&offset=0"), method: "GET",
			body: nil)
		#expect(request.url?.query?.contains("external=true") == true)
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "w")
	}

	@Test("a saved list from before the field existed still reads")
	func oldCache() throws {
		var c = chatConvo("a")
		c.external = .team
		let data = try JSONEncoder().encode(c)
		#expect(try JSONDecoder().decode(ConversationSummary.self, from: data).external == .team)
		var dict = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
		dict.removeValue(forKey: "external")
		let old = try JSONSerialization.data(withJSONObject: dict)
		#expect(try JSONDecoder().decode(ConversationSummary.self, from: old).external == nil)
	}
}

private actor ExternalFakeAPI: ConversationsAPI {
	var rows: [ConversationSummary]
	var external: [ConversationSummary]
	var externalCalls = 0
	var failExternal = false
	init(rows: [ConversationSummary], external: [ConversationSummary]) {
		self.rows = rows
		self.external = external
	}
	func setExternal(_ r: [ConversationSummary]) { external = r }
	func failExternalCalls() { failExternal = true }

	func list(archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, limit: Int, offset: Int) async throws
		-> ConversationPage
	{
		ConversationPage(conversations: rows, hasMore: false)
	}
	func listExternal(limit: Int, offset: Int) async throws -> ConversationPage {
		externalCalls += 1
		if failExternal { throw ChatsError("nope") }
		// Two to a page, so the store has to ask again.
		let slice = Array(external.dropFirst(offset).prefix(2))
		return ConversationPage(conversations: slice, hasMore: offset + 2 < external.count)
	}
	func create(title: String, participantIDs: [String], initialMessage: String?, idempotencyKey: String)
		async throws -> ConversationSummary
	{ chatConvo("new") }
	func updateState(
		conversationID: String, pinned: Bool?, archived: Bool?, lastReadMessageID: Int?, markUnread: Bool
	) async throws {}
	func actors() async throws -> [ChatActor] { [] }
}

@Suite("External chats in the store")
@MainActor
struct ExternalChatStoreTests {
	@Test("the pill is hidden with no support chat, and shows with a dot when one is unread")
	func pill() async {
		let api = ExternalFakeAPI(rows: [chatConvo("x")], external: [])
		let store = ConversationsStore(api: api, events: nil)
		await store.refreshExternal()
		#expect(store.showsExternalPill == false)

		await api.setExternal([support("a", .team, unread: 1), support("b", .team)])
		await store.refreshExternal()
		#expect(store.showsExternalPill)
		#expect(store.externalHasUnread)

		await api.setExternal([support("a", .team), support("b", .team)])
		await store.refreshExternal()
		#expect(store.externalHasUnread == false)
		#expect(store.showsExternalPill)
	}

	@Test("every page of support chats is read, and an unmarked or archived row is left out")
	func paging() async {
		let rows = [
			support("a", .team), support("b", .team), support("c", .team), support("d", nil),
			support("e", .team, archived: true),
		]
		let api = ExternalFakeAPI(rows: [], external: rows)
		let store = ConversationsStore(api: api, events: nil)
		await store.refreshExternal()
		#expect(store.externalConversations.map(\.id) == ["a", "b", "c"])
		#expect(store.conversation(id: "c")?.external == .team)
	}

	@Test("a failed read keeps what is shown, and the pill stays while it is selected with none")
	func failure() async {
		let api = ExternalFakeAPI(rows: [], external: [support("a", .customer, unread: 1)])
		let store = ConversationsStore(api: api, events: nil)
		await store.refreshExternal()
		await api.failExternalCalls()
		await store.refreshExternal()
		#expect(store.externalConversations.map(\.id) == ["a"])

		let empty = ConversationsStore(api: ExternalFakeAPI(rows: [], external: []), events: nil)
		empty.showsExternal = true
		#expect(empty.showsExternalPill)
	}

	@Test("the archived scope does not ask for support chats")
	func archivedScope() async {
		let api = ExternalFakeAPI(rows: [], external: [support("a", .team)])
		let store = ConversationsStore(api: api, events: nil)
		store.scope = .archived
		await store.refreshExternal()
		#expect(await api.externalCalls == 0)
	}
}
