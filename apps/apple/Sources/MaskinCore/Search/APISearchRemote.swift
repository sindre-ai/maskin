import Foundation
import MaskinAPI
import OpenAPIRuntime

/// Production `SearchRemote`. The server search (`GET /api/search`) goes through a plain
/// `URLSession`, not the generated client: the checked-in client is older than that route (same
/// reason as `APIChatSearch`). Files and the @ menu's people use the generated client. Responses are
/// re-decoded into the small DTOs below so generated payload types never leak.
public struct APISearchRemote: SearchRemote, PageSearchRanking {
	private let client: Client
	private let baseURL: URL
	private let clientSource: String
	private let credentials: MaskinCredentialsProvider
	private let session: URLSession
	/// The most rows the server search returns (`limit` in its query).
	private static let maxLimit = 150
	/// A search hides archived rows unless Archived is asked for. The list pages show every row, so
	/// all five status groups go along (the web's STATUS_GROUP_KEYS).
	private static let everyStatus = ["needs_you", "in_progress", "new", "done", "archived"]

	public init(
		client: Client, baseURL: URL, clientSource: String, credentials: @escaping MaskinCredentialsProvider,
		session: URLSession = .shared
	) {
		self.client = client
		self.baseURL = baseURL
		self.clientSource = clientSource
		self.credentials = credentials
		self.session = session
	}

	private func workspaceHeader() async -> String { await credentials()?.workspaceId ?? "" }

	public func search(query: String, participants: [String], limit: Int) async throws -> SearchAnswer {
		try await search(query: query, participants: participants, filters: SearchFilters(), limit: limit)
	}

	public func search(
		query: String, participants: [String], filters: SearchFilters, limit: Int
	) async throws -> SearchAnswer {
		let request = await makeRequest(
			query: query, participants: participants, limit: limit,
			statuses: SearchStatus.allCases.filter { filters.statuses.contains($0) }.map(\.rawValue),
			sort: filters.sort, updatedAfter: filters.updatedAfter(now: Date()))
		return try await answer(for: request)
	}

	/// The Agents and Flows pages' order: the same server search for one type, with every status
	/// asked for (the pages list archived rows too), best match first. Only the ids are kept.
	public func rankedIDs(query: String, type: PageSearchType) async throws -> [String] {
		let request = await makeRequest(
			query: query, participants: [], limit: Self.maxLimit, types: [type.rawValue], statuses: Self.everyStatus)
		return try await answer(for: request).results.map(\.entityId)
	}

	private func answer(for request: URLRequest) async throws -> SearchAnswer {
		let data: Data
		let status: Int
		do {
			let (body, response) = try await session.data(for: request)
			data = body
			status = (response as? HTTPURLResponse)?.statusCode ?? 0
		} catch {
			if RemoteFailure.isCancellation(error) { throw error }
			throw RemoteFailure.searchError(error)
		}
		guard status == 200 else { throw SearchError("Search failed.") }
		return try Self.decode(data)
	}

	/// Built apart from sending so tests can read the URL and headers. Unless asked for, no types or
	/// statuses are sent, so the server applies its defaults, the same as the web Search page
	/// (every group, archived chats stay out).
	func makeRequest(
		query: String, participants: [String], limit: Int, types: [String] = [], statuses: [String] = [],
		sort: SearchSort = .relevance, updatedAfter: String? = nil
	) async -> URLRequest {
		let url = baseURL.appendingPathComponent("api/search")
		var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
		var items = [URLQueryItem(name: "limit", value: String(min(limit, Self.maxLimit)))]
		if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
		if !types.isEmpty { items.append(URLQueryItem(name: "types", value: types.joined(separator: ","))) }
		if !statuses.isEmpty { items.append(URLQueryItem(name: "statuses", value: statuses.joined(separator: ","))) }
		if !participants.isEmpty { items.append(URLQueryItem(name: "participants", value: participants.joined(separator: ","))) }
		if sort != .relevance { items.append(URLQueryItem(name: "sort", value: sort.rawValue)) }
		if let updatedAfter { items.append(URLQueryItem(name: "updated_after", value: updatedAfter)) }
		parts?.queryItems = items
		var request = URLRequest(url: parts?.url ?? url)
		request.httpMethod = "GET"
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(clientSource, forHTTPHeaderField: "X-Client-Source")
		if let creds = await credentials() {
			request.setValue("Bearer \(creds.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = creds.workspaceId { request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id") }
		}
		return request
	}

	public func searchFiles(query: String, limit: Int) async throws -> [SearchResult] {
		let workspace = await workspaceHeader()
		do {
			let output = try await client.get_sol_api_sol_files(
				.init(
					query: .init(q: query, limit: min(limit, ServerLimits.maxPageSize)),
					headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
			guard case .ok(let ok) = output else { throw SearchError("Search failed.") }
			return try Self.convert(ok.body.json, as: [FileHit].self).map(\.result)
		} catch {
			throw RemoteFailure.searchError(error)
		}
	}

	public func people() async throws -> [SearchPerson] {
		let workspace = await workspaceHeader()
		do {
			// Filter after paging: a page trimmed to humans or agents would look short and stop the walk.
			let actors = try await ServerLimits.fetchAll(maxPages: 5) { limit, offset in
				let output = try await client.get_sol_api_sol_actors(
					.init(
						query: .init(limit: limit, offset: offset),
						headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
				guard case .ok(let ok) = output else { throw SearchError("Search failed.") }
				return try Self.convert(ok.body.json, as: [ActorHit].self)
			}
			return actors.compactMap(\.person)
		} catch {
			throw RemoteFailure.searchError(error)
		}
	}

	/// Maps the server's rows onto results, keeping the server's order. A group this version does not
	/// know is left out.
	static func decode(_ data: Data) throws -> SearchAnswer {
		let response: ServerSearchDTO
		do { response = try JSONDecoder().decode(ServerSearchDTO.self, from: data) } catch {
			throw SearchError("Maskin sent a reply this version can't read. Update the app and try again.")
		}
		let counts = response.facets?.statuses.map { raw in
			Dictionary(uniqueKeysWithValues: raw.compactMap { key, value in SearchStatus(rawValue: key).map { ($0, value) } })
		}
		return SearchAnswer(
			results: response.results.compactMap(\.result), isPartial: !(response.partial ?? []).isEmpty,
			statusCounts: counts)
	}

	static func convert<T: Decodable>(_ value: some Encodable, as: T.Type) throws -> T {
		try JSONDecoder().decode(T.self, from: JSONEncoder().encode(value))
	}
}

// MARK: - DTOs

private struct ServerSearchDTO: Decodable {
	struct Row: Decodable {
		var id: String
		var group: String
		var type: String
		var title: String
		var sub: String?
		var snippet: String?
		var status: String
		var updatedAt: String?

		var result: SearchResult? {
			let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
			let date = updatedAt.flatMap(ISODate.parse)
			let humanStatus = status.replacingOccurrences(of: "_", with: " ")
			switch group {
			case "chats":
				return SearchResult(
					kind: .chat, entityId: id, title: trimmed.isEmpty ? "Untitled chat" : trimmed, subtitle: sub ?? "",
					snippet: snippet ?? "", updatedAt: date)
			case "agents":
				return SearchResult(kind: .agent, entityId: id, title: trimmed, snippet: snippet ?? "", updatedAt: date)
			case "people":
				// No date: a person's updated time is a profile edit, which misleads.
				return SearchResult(
					kind: .person, entityId: id, title: trimmed.isEmpty ? "Unnamed" : trimmed, subtitle: sub ?? "")
			case "automations":
				return SearchResult(
					kind: .automation, entityId: id, title: trimmed.isEmpty ? "Untitled automation" : trimmed,
					subtitle: sub ?? "", snippet: snippet ?? "", detail: humanStatus, updatedAt: date)
			case "loops", "objects":
				return SearchResult(
					kind: .object, entityId: id, title: trimmed.isEmpty ? "Untitled" : trimmed, subtitle: humanStatus,
					snippet: snippet ?? "", detail: group == "loops" ? "loop" : type, updatedAt: date)
			default:
				return nil
			}
		}
	}
	struct Facets: Decodable {
		var statuses: [String: Int]?
	}
	var results: [Row]
	var partial: [String]?
	var facets: Facets?
}

private struct FileHit: Decodable {
	var id: String
	var name: String
	var description: String?
	var mimeType: String
	var updatedAt: String?

	var result: SearchResult {
		SearchResult(
			kind: .file, entityId: id, title: name, subtitle: FileContentKind.label(forMime: mimeType),
			snippet: description ?? "", detail: mimeType, updatedAt: updatedAt.flatMap(ISODate.parse))
	}
}

private struct ActorHit: Decodable {
	var id: String
	var type: String
	var name: String

	/// Nil for anything that is neither a person nor an agent.
	var person: SearchPerson? {
		guard type == "human" || type == "agent" else { return nil }
		return SearchPerson(id: id, name: name, isAgent: type == "agent")
	}
}
