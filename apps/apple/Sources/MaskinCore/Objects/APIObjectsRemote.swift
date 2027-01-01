import Foundation
import MaskinAPI
import OpenAPIRuntime

/// Production `ObjectsRemote`: the generated client behind a private adapter. Generated operation
/// names and payload types stay inside this file; responses are re-decoded into the small DTOs
/// below so the mapping is written once instead of once per operation.
public struct APIObjectsRemote: ObjectsRemote {
	private let client: Client
	private let credentials: MaskinCredentialsProvider
	/// Where the raw calls go: the generated client has no operation for approving a draft yet.
	/// Without it `approve` reports that it can't.
	private let raw: RawTransport?

	struct RawTransport: Sendable {
		var baseURL: URL
		var clientSource: String
		var session: URLSession
	}

	public init(client: Client, credentials: @escaping MaskinCredentialsProvider) {
		self.client = client
		self.credentials = credentials
		self.raw = nil
	}

	public init(
		client: Client, credentials: @escaping MaskinCredentialsProvider, baseURL: URL, clientSource: String,
		session: URLSession = .shared
	) {
		self.client = client
		self.credentials = credentials
		self.raw = RawTransport(baseURL: baseURL, clientSource: clientSource, session: session)
	}

	/// Required by the generated signatures; the auth middleware stamps the same value.
	private func workspaceHeader() async -> String { await credentials()?.workspaceId ?? "" }

	// MARK: List

	public func list(_ query: ObjectsQuery) async throws -> [WorkObject] {
		let workspace = await workspaceHeader()
		do {
			if !query.search.isEmpty {
				let output = try await client.get_sol_api_sol_objects_sol_search(
					.init(
						query: .init(
							q: query.search, _type: query.type, status: query.status, limit: min(query.limit, ServerLimits.maxPageSize),
							offset: query.offset),
						headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
				guard case .ok(let ok) = output else { throw Self.failure(output) }
				return try Self.convert(ok.body.json, as: [ObjectDTO].self).map(\.model)
			}
			let output = try await client.get_sol_api_sol_objects(
				.init(
					query: .init(
						_type: query.type, status: query.status, driver: query.driver, sort: query.sort.serverField,
						order: query.sort.serverAscending != query.reversed ? .asc : .desc,
						limit: min(query.limit, ServerLimits.maxPageSize), offset: query.offset),
					headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
			guard case .ok(let ok) = output else { throw Self.failure(output) }
			return try Self.convert(ok.body.json, as: [ObjectDTO].self).map(\.model)
		} catch {
			throw Self.wrap(error)
		}
	}

	// MARK: Board

	public func board(_ query: ObjectsBoardQuery) async throws -> [ObjectsBoardColumn] {
		let workspace = await workspaceHeader()
		do {
			let output = try await client.get_sol_api_sol_objects_sol_board(
				.init(
					query: .init(
						_type: query.type, sort: query.sort.serverField,
						order: query.sort.serverAscending ? .asc : .desc,
						limit: min(query.limit, ServerLimits.maxPageSize), offset: query.offset,
						column: query.column),
					headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
			guard case .ok(let ok) = output else { throw Self.failure(output) }
			return try Self.convert(ok.body.json, as: BoardDTO.self).columns.map(\.model)
		} catch {
			throw Self.wrap(error)
		}
	}

	// MARK: Detail

	public func graph(objectId: String) async throws -> ObjectGraph {
		let workspace = await workspaceHeader()
		do {
			let output = try await client.get_sol_api_sol_objects_sol__lcub_id_rcub__sol_graph(
				.init(
					path: .init(id: objectId),
					headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
			switch output {
			case .ok(let ok):
				return try Self.convert(ok.body.json, as: GraphDTO.self).model
			case .notFound:
				throw ObjectsError(ObjectsRemoteMessages.notFound)
			default:
				throw Self.failure(output)
			}
		} catch {
			throw Self.wrap(error)
		}
	}

	// MARK: Writes

	public func create(_ draft: ObjectDraft, idempotencyKey: String) async throws -> WorkObject {
		let workspace = await workspaceHeader()
		let title = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
		let content = draft.content.trimmingCharacters(in: .whitespacesAndNewlines)
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_objects(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspace),
						body: .json(
							.init(
								_type: draft.type, title: title.isEmpty ? nil : title,
								content: content.isEmpty ? nil : content, status: draft.status))))
			}
			guard case .created(let created) = output else { throw Self.failure(output) }
			return try Self.convert(created.body.json, as: ObjectDTO.self).model
		} catch {
			throw Self.wrap(error)
		}
	}

	public func update(
		objectId: String, patch: ObjectPatch, idempotencyKey: String
	) async throws -> WorkObject {
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.patch_sol_api_sol_objects_sol__lcub_id_rcub_(
					.init(
						path: .init(id: objectId),
						body: .json(
							.init(
								title: patch.title, content: patch.content, status: patch.status,
								metadata: try Self.metadataPatch(patch.metadata), driver: patch.driver,
								chat: patch.chat.map {
									.init(conversation_id: $0.conversationID, agent_id: $0.agentID)
								}))))
			}
			switch output {
			case .ok(let ok): return try Self.convert(ok.body.json, as: ObjectDTO.self).model
			case .notFound: throw ObjectsError(ObjectsRemoteMessages.notFound)
			default: throw Self.failure(output)
			}
		} catch {
			throw Self.wrap(error)
		}
	}

	/// Only the changed keys (the server shallow-merges); an empty string becomes JSON null so
	/// the key is cleared.
	static func metadataPatch(
		_ metadata: [String: String]?
	) throws -> Operations.patch_sol_api_sol_objects_sol__lcub_id_rcub_.Input.Body.jsonPayload.metadataPayload? {
		guard let metadata, !metadata.isEmpty else { return nil }
		var values: [String: OpenAPIValueContainer] = [:]
		for (key, value) in metadata {
			values[key] = try OpenAPIValueContainer(unvalidatedValue: value.isEmpty ? nil : value)
		}
		return .init(additionalProperties: values)
	}

	public func createRelationship(
		sourceId: String, sourceType: String, targetId: String, targetType: String, type: String,
		idempotencyKey: String
	) async throws -> ObjectLink {
		let workspace = await workspaceHeader()
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_relationships(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspace),
						body: .json(
							.init(
								source_type: sourceType, source_id: sourceId, target_type: targetType,
								target_id: targetId, _type: type))))
			}
			guard case .created(let created) = output else { throw Self.failure(output) }
			let dto = try Self.convert(created.body.json, as: RelationshipDTO.self)
			let title = dto.targetTitle?.isEmpty == false ? dto.targetTitle : nil
			return ObjectLink(
				id: dto.id, relation: dto.type, isOutgoing: true, otherId: dto.targetId,
				otherType: dto.targetType, otherTitle: title ?? "Untitled")
		} catch {
			throw Self.wrap(error)
		}
	}

	public func delete(objectId: String) async throws {
		do {
			let output = try await client.delete_sol_api_sol_objects_sol__lcub_id_rcub_(
				.init(path: .init(id: objectId)))
			guard case .ok = output else { throw Self.failure(output) }
		} catch {
			throw Self.wrap(error)
		}
	}

	public func setStarred(objectId: String, starred: Bool) async throws {
		let workspace = await workspaceHeader()
		do {
			if starred {
				let output = try await client.post_sol_api_sol_objects_sol__lcub_id_rcub__sol_star(
					.init(
						path: .init(id: objectId),
						headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
				guard case .ok = output else { throw Self.failure(output) }
			} else {
				let output = try await client.delete_sol_api_sol_objects_sol__lcub_id_rcub__sol_star(
					.init(
						path: .init(id: objectId),
						headers: .init(x_hyphen_workspace_hyphen_id: workspace)))
				guard case .ok = output else { throw Self.failure(output) }
			}
		} catch {
			throw Self.wrap(error)
		}
	}

	/// `{ "refs": [ids] }`, or nothing when no object is linked.
	static func refsMetadata(
		_ refs: [String]
	) throws -> Operations.post_sol_api_sol_events.Input.Body.jsonPayload.metadataPayload? {
		guard !refs.isEmpty else { return nil }
		return .init(additionalProperties: ["refs": try .init(unvalidatedValue: refs)])
	}

	public func postComment(
		objectId: String, content: String, mentions: [String], refs: [String],
		attachmentFileIds: [String], parentEventId: Int?, idempotencyKey: String
	) async throws -> ObjectEvent {
		let workspace = await workspaceHeader()
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_events(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspace),
						body: .json(
							.init(
								entity_id: objectId, content: content,
								mentions: mentions.isEmpty ? nil : mentions, parent_event_id: parentEventId,
								attachment_file_ids: attachmentFileIds.isEmpty ? nil : attachmentFileIds,
								metadata: try Self.refsMetadata(refs)))))
			}
			guard case .created(let created) = output else { throw Self.failure(output) }
			return try Self.convert(created.body.json, as: EventDTO.self).model
		} catch {
			throw Self.wrap(error)
		}
	}

	public func editComment(eventId: Int, content: String) async throws {
		guard let raw else { throw ObjectsError("Editing a comment isn't available here.") }
		let request = await makeEditCommentRequest(eventId: eventId, content: content, transport: raw)
		let data: Data
		let response: URLResponse
		do {
			(data, response) = try await raw.session.data(for: request)
		} catch {
			throw Self.wrap(error)
		}
		try Self.editCommentResult(status: (response as? HTTPURLResponse)?.statusCode ?? 0)
	}

	/// Built apart from sending so a test can read the path, headers and body.
	func makeEditCommentRequest(eventId: Int, content: String, transport: RawTransport) async -> URLRequest {
		var request = URLRequest(url: transport.baseURL.appendingPathComponent("api/events/\(eventId)"))
		request.httpMethod = "PATCH"
		request.timeoutInterval = 30
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		request.setValue(transport.clientSource, forHTTPHeaderField: "X-Client-Source")
		if let credentials = await credentials() {
			request.setValue("Bearer \(credentials.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = credentials.workspaceId {
				request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id")
			}
		}
		request.httpBody = try? JSONEncoder().encode(["content": content])
		return request
	}

	/// What a response to a comment edit means: nothing to read on success, a plain reason if not.
	static func editCommentResult(status: Int) throws {
		switch status {
		case 200..<300: return
		case 403: throw ObjectsError("Only the person who wrote a comment can edit it.")
		case 404: throw ObjectsError("That comment is gone.")
		default: throw ObjectsError("The server couldn't save the edit.")
		}
	}

	// MARK: Directory

	public func actors() async throws -> [ActorRef] {
		do {
			let header = await workspaceHeader()
			return try await ServerLimits.fetchAll { limit, offset in
				let output = try await client.get_sol_api_sol_actors(
					.init(
						query: .init(limit: limit, offset: offset),
						headers: .init(x_hyphen_workspace_hyphen_id: header)))
				guard case .ok(let ok) = output else { throw Self.failure(output) }
				return try Self.convert(ok.body.json, as: [ActorDTO].self).map {
					ActorRef(id: $0.id, name: $0.name, isAgent: $0.type == "agent")
				}
			}
		} catch {
			throw Self.wrap(error)
		}
	}

	public func schema(workspaceId: String) async throws -> ObjectsSchema {
		do {
			let output = try await client.get_sol_api_sol_workspaces()
			guard case .ok(let ok) = output else { throw Self.failure(output) }
			let workspaces = try Self.convert(ok.body.json, as: [WorkspaceDTO].self)
			guard let settings = workspaces.first(where: { $0.id == workspaceId })?.settings else {
				return .fallback
			}
			return Self.schema(from: settings)
		} catch {
			throw Self.wrap(error)
		}
	}

	/// The status order per type the workspace's settings list; empty when it lists none.
	static func statuses(from settings: JSONValue) -> [String: [String]] {
		var statuses: [String: [String]] = [:]
		if case .object(let raw)? = settings["statuses"] {
			for (type, value) in raw {
				if case .array(let items) = value { statuses[type] = items.compactMap(\.stringValue) }
			}
		}
		return statuses
	}

	static func schema(from settings: JSONValue) -> ObjectsSchema {
		let statuses = statuses(from: settings)
		var names: [String: String] = [:]
		if case .object(let raw)? = settings["display_names"] {
			for (type, value) in raw { if let s = value.stringValue { names[type] = s } }
		}
		guard !statuses.isEmpty else { return .fallback }
		let core = ["insight", "bet", "task"].filter { statuses[$0] != nil }
		// Loops have their own surface; everything else is a custom type worth listing.
		let custom = statuses.keys.filter { !["insight", "bet", "task", "loop"].contains($0) }.sorted()
		return ObjectsSchema(
			types: core + custom,
			displayNames: ObjectsSchema.fallback.displayNames.merging(names) { $1 },
			statuses: ObjectsSchema.fallback.statuses.merging(statuses) { $1 })
	}

	// MARK: Mapping helpers

	static func convert<T: Decodable>(_ value: some Encodable, as: T.Type) throws -> T {
		let data = try JSONEncoder().encode(value)
		return try JSONDecoder().decode(T.self, from: data)
	}

	private static func failure(_ output: some Any) -> ObjectsError {
		ObjectsError("The server couldn't complete that request.")
	}

	static func wrap(_ error: Error) -> ObjectsError {
		if let error = error as? ObjectsError { return error }
		ErrorReporter.shared.reportThrown(error)
		var current: Error? = error
		while let e = current {
			if let url = e as? URLError {
				let offline: Set<URLError.Code> = [
					.notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost,
					.cannotFindHost, .timedOut, .dataNotAllowed,
				]
				return ObjectsError(
					offline.contains(url.code)
						? "You're offline." : "Couldn't reach the server.",
					isOffline: offline.contains(url.code))
			}
			current = (e as? ClientError)?.underlyingError
		}
		return ObjectsError("Something went wrong. Try again.")
	}
}

// MARK: - DTOs

private struct ObjectDTO: Decodable {
	var id: String
	var type: String
	var title: String?
	var content: String?
	var status: String
	var metadata: [String: JSONValue]?
	var driver: String?
	var createdBy: String?
	var createdAt: String?
	var updatedAt: String?
	var activeSessionId: String?
	var activeSessionCurrentActivity: String?
	var last_session: LastSessionDTO?
	var next_step: NextStepDTO?
	var done_when: DoneWhenDTO?
	var go_ahead: GoAheadDTO?
	var is_starred_by_me: Bool?
	var unread_count: Double?

	struct NextStepDTO: Decodable {
		var action: String?
		var owner_id: String?
		var due_at: String?
		var status: String?
		var blocked_on_object_id: String?
		var blocked_on_actor_id: String?
		var blocked_on_decision_comment_id: Double?
		var blocked_reason: String?

		/// Only an open or a blocked step with words shows; a done or skipped one is nothing.
		var model: ObjectNextStep? {
			guard let action, !action.isEmpty, status == "open" || status == "blocked" else { return nil }
			func clean(_ s: String?) -> String? { (s ?? "").isEmpty ? nil : s }
			return ObjectNextStep(
				action: action, ownerId: clean(owner_id), dueAt: due_at.flatMap(ISODate.parse),
				isBlocked: status == "blocked", blockedOnObjectId: clean(blocked_on_object_id),
				blockedOnActorId: clean(blocked_on_actor_id), blockedOnDecision: blocked_on_decision_comment_id != nil,
				blockedReason: clean(blocked_reason))
		}
	}

	struct DoneWhenDTO: Decodable {
		struct Line: Decodable { var state: String? }
		var status: String?
		var lines: [Line]?
		var true_count: Double?
		var total: Double?

		var model: ObjectDoneWhen? {
			guard let total else { return nil }
			return ObjectDoneWhen(
				isApproved: status == "approved", trueCount: Int(true_count ?? 0), total: Int(total),
				lineStates: (lines ?? []).map { $0.state == "true" })
		}
	}

	struct GoAheadDTO: Decodable {
		var granted_by_name: String?
		var granted_at: String?

		var model: ObjectGoAhead? {
			guard let granted_by_name, !granted_by_name.isEmpty else { return nil }
			return ObjectGoAhead(grantedByName: granted_by_name, grantedAt: granted_at.flatMap(ISODate.parse))
		}
	}

	struct LastSessionDTO: Decodable {
		var id: String?
		var status: String?
		var agent_id: String?
		var started_at: String?
		var failure_reason: String?
		var chat_id: String?
		var created_by_actor_id: String?

		var model: ObjectSession? {
			guard let id, !id.isEmpty, let status, let agent_id, !agent_id.isEmpty else { return nil }
			func clean(_ s: String?) -> String? { (s ?? "").isEmpty ? nil : s }
			return ObjectSession(
				id: id, status: status, agentID: agent_id, startedAt: started_at.flatMap(ISODate.parse),
				failureReason: clean(failure_reason), chatID: clean(chat_id),
				createdByActorID: clean(created_by_actor_id))
		}
	}

	var model: WorkObject {
		var scalars: [String: String] = [:]
		for (key, value) in metadata ?? [:] {
			switch value {
			case .string(let s) where !s.isEmpty: scalars[key] = s
			case .number(let n): scalars[key] = n.rounded() == n ? String(Int(n)) : String(n)
			case .bool(let b): scalars[key] = b ? "Yes" : "No"
			default: break
			}
		}
		var object = WorkObject(
			id: id, type: type, title: title, content: content, status: status, metadata: scalars,
			driverId: driver, createdBy: createdBy, createdAt: createdAt.flatMap(ISODate.parse),
			updatedAt: updatedAt.flatMap(ISODate.parse), isStarred: is_starred_by_me ?? false,
			unreadCount: Int(unread_count ?? 0), activeActivity: activeSessionCurrentActivity,
			hasActiveSession: !(activeSessionId ?? "").isEmpty)
		object.lastSession = last_session?.model
		object.nextStep = next_step?.model
		object.doneWhen = done_when?.model
		object.goAhead = go_ahead?.model
		return object
	}
}

private struct BoardDTO: Decodable {
	struct Column: Decodable {
		var id: String
		var value: String
		var total: Double
		var objects: [ObjectDTO]

		var model: ObjectsBoardColumn {
			ObjectsBoardColumn(id: id, value: value, total: Int(total), objects: objects.map(\.model))
		}
	}

	var columns: [Column]
}

private struct RelationshipDTO: Decodable {
	var id: String
	var sourceType: String
	var sourceId: String
	var sourceTitle: String?
	var targetType: String
	var targetId: String
	var targetTitle: String?
	var type: String
	var createdBy: String?
	var createdAt: String?
}

private struct EventDTO: Decodable {
	var id: Double
	var actorId: String?
	var action: String
	var data: JSONValue?
	var createdAt: String?
	var description: String?

	var model: ObjectEvent {
		ObjectEvent(
			id: Int(id), actorId: actorId, action: action, data: data,
			createdAt: createdAt.flatMap(ISODate.parse), summary: description)
	}
}

private struct GraphDTO: Decodable {
	var object: ObjectDTO
	var relationships: [RelationshipDTO]?
	var connected_objects: [ObjectDTO]?
	var events: [EventDTO]?

	var model: ObjectGraph {
		let me = object.id
		let others = Dictionary((connected_objects ?? []).map { ($0.id, $0) }, uniquingKeysWith: { $1 })
		let links: [ObjectLink] = (relationships ?? []).compactMap { rel in
			let outgoing = rel.sourceId == me
			guard outgoing || rel.targetId == me else { return nil }
			let otherId = outgoing ? rel.targetId : rel.sourceId
			let known = others[otherId]
			let title = known?.title ?? (outgoing ? rel.targetTitle : rel.sourceTitle)
			return ObjectLink(
				id: rel.id, relation: rel.type, isOutgoing: outgoing, otherId: otherId,
				otherType: known?.type ?? (outgoing ? rel.targetType : rel.sourceType),
				otherTitle: (title?.isEmpty == false ? title : nil) ?? "Untitled",
				otherStatus: known?.status, otherDriver: known?.driver)
		}
		let edges = (relationships ?? []).map {
			OriginEdge(
				type: $0.type, sourceType: $0.sourceType, sourceId: $0.sourceId, targetType: $0.targetType,
				targetId: $0.targetId, createdBy: $0.createdBy, createdAt: $0.createdAt.flatMap(ISODate.parse))
		}
		return ObjectGraph(
			object: object.model, links: links, events: (events ?? []).map(\.model),
			origin: ObjectOrigin.resolve(objectId: me, edges: edges))
	}
}

private struct ActorDTO: Decodable {
	var id: String
	var type: String
	var name: String
}

private struct WorkspaceDTO: Decodable {
	var id: String
	var settings: JSONValue?
}

enum ISODate {
	static func parse(_ s: String) -> Date? {
		let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
		return (try? fractional.parse(s)) ?? (try? Date.ISO8601FormatStyle().parse(s))
	}
}

// MARK: - Go-ahead

extension APIObjectsRemote {
	/// One object as the server sends it, read straight from JSON (a test reads the page-top fields).
	static func workObject(fromJSON body: Data) -> WorkObject? {
		try? JSONDecoder().decode(ObjectDTO.self, from: body).model
	}

	/// The generated client has no go-ahead call yet, so this sends the DELETE with the raw transport.
	public func takeBackGoAhead(objectId: String) async throws {
		guard let raw else { throw ObjectsError("Taking the go-ahead back isn't available here.") }
		let request = await makeTakeBackGoAheadRequest(objectId: objectId, transport: raw)
		let response: URLResponse
		do {
			(_, response) = try await raw.session.data(for: request)
		} catch {
			throw Self.wrap(error)
		}
		try Self.takeBackGoAheadResult(status: (response as? HTTPURLResponse)?.statusCode ?? 0)
	}

	/// Built apart from sending so a test can read the path and headers.
	func makeTakeBackGoAheadRequest(objectId: String, transport: RawTransport) async -> URLRequest {
		var request = URLRequest(
			url: transport.baseURL.appendingPathComponent("api/objects/\(objectId)/go-ahead"))
		request.httpMethod = "DELETE"
		request.timeoutInterval = 30
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(transport.clientSource, forHTTPHeaderField: "X-Client-Source")
		if let credentials = await credentials() {
			request.setValue("Bearer \(credentials.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = credentials.workspaceId {
				request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id")
			}
		}
		return request
	}

	/// 404 means there was none to take back: the page already shows what the person wanted.
	static func takeBackGoAheadResult(status: Int) throws {
		switch status {
		case 200..<300, 404: return
		case 403: throw ObjectsError("You can't take that go-ahead back.")
		default: throw ObjectsError("Could not take the go-ahead back")
		}
	}
}

// MARK: - Continuation

extension APIObjectsRemote {
	/// The generated client has no `continuation` field yet, so this reads it from the same
	/// `GET /api/objects/{id}` with the raw transport. Any failure means no line, never an error.
	public func continuation(objectId: String) async -> ObjectContinuation? {
		guard let raw else { return nil }
		let request = await makeContinuationRequest(objectId: objectId, transport: raw)
		guard let (data, response) = try? await raw.session.data(for: request) else { return nil }
		return Self.continuationResult(status: (response as? HTTPURLResponse)?.statusCode ?? 0, body: data)
	}

	/// Built apart from sending so a test can read the path and headers.
	func makeContinuationRequest(objectId: String, transport: RawTransport) async -> URLRequest {
		var request = URLRequest(url: transport.baseURL.appendingPathComponent("api/objects/\(objectId)"))
		request.httpMethod = "GET"
		request.timeoutInterval = 30
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(transport.clientSource, forHTTPHeaderField: "X-Client-Source")
		if let credentials = await credentials() {
			request.setValue("Bearer \(credentials.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = credentials.workspaceId {
				request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id")
			}
		}
		return request
	}

	static func continuationResult(status: Int, body: Data) -> ObjectContinuation? {
		struct Envelope: Decodable {
			struct Continuation: Decodable {
				var sessions_today: Int?
				var last_stop_reason: String?
				var last_stop_detail: String?
			}
			var continuation: Continuation?
		}
		guard (200..<300).contains(status),
			let found = try? JSONDecoder().decode(Envelope.self, from: body).continuation
		else { return nil }
		let model = ObjectContinuation(
			sessionsToday: found.sessions_today ?? 0, lastStopReason: found.last_stop_reason,
			lastStopDetail: found.last_stop_detail)
		return model.line == nil ? nil : model
	}
}

// MARK: - Drafts

extension APIObjectsRemote: ObjectDraftsRemote {
	public func detail(objectId: String) async throws -> ObjectDetail {
		do {
			let output = try await client.get_sol_api_sol_objects_sol__lcub_id_rcub_(.init(path: .init(id: objectId)))
			switch output {
			case .ok(let ok):
				return try Self.convert(ok.body.json, as: DetailDTO.self).model
			case .notFound:
				throw ObjectsError(ObjectsRemoteMessages.notFound)
			default:
				throw Self.failure(output)
			}
		} catch {
			throw Self.wrap(error)
		}
	}

	public func workspaceStatuses(workspaceId: String) async -> [String: [String]] {
		guard let output = try? await client.get_sol_api_sol_workspaces(), case .ok(let ok) = output,
			let workspaces = try? Self.convert(ok.body.json, as: [WorkspaceDTO].self),
			let settings = workspaces.first(where: { $0.id == workspaceId })?.settings
		else { return [:] }
		return Self.statuses(from: settings)
	}

	public func save(objectId: String, content: String?, subject: String?, idempotencyKey: String) async throws {
		let patch = ObjectPatch(content: content, metadata: subject.map { ["subject": $0] })
		_ = try await update(objectId: objectId, patch: patch, idempotencyKey: idempotencyKey)
	}

	public func approve(objectId: String, contentHash: String, idempotencyKey: String) async throws -> ObjectPreview {
		guard let raw else { throw ObjectApprovalError.other("Approving isn't available here.") }
		let request = await makeApprovalRequest(
			objectId: objectId, contentHash: contentHash, idempotencyKey: idempotencyKey, transport: raw)
		let data: Data
		let response: URLResponse
		do {
			(data, response) = try await raw.session.data(for: request)
		} catch {
			let offline = Self.wrap(error).isOffline
			throw offline ? ObjectApprovalError.offline : ObjectApprovalError.other("Couldn't reach Maskin.")
		}
		let status = (response as? HTTPURLResponse)?.statusCode ?? 0
		return try Self.approvalResult(status: status, body: data)
	}

	var rawTransportForTesting: RawTransport? { raw }

	/// Built apart from sending so a test can read the path, headers and body.
	func makeApprovalRequest(
		objectId: String, contentHash: String, idempotencyKey: String, transport: RawTransport
	) async -> URLRequest {
		var request = URLRequest(
			url: transport.baseURL.appendingPathComponent("api/objects/\(objectId)/approval"))
		request.httpMethod = "POST"
		request.timeoutInterval = 30
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		request.setValue(transport.clientSource, forHTTPHeaderField: "X-Client-Source")
		request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
		if let credentials = await credentials() {
			request.setValue("Bearer \(credentials.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = credentials.workspaceId {
				request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id")
			}
		}
		request.httpBody = try? JSONEncoder().encode(["content_hash": contentHash])
		return request
	}

	/// What a response to the approval means: the new preview, or why not.
	static func approvalResult(status: Int, body: Data) throws -> ObjectPreview {
		struct Envelope: Decodable {
			struct Failure: Decodable {
				struct Detail: Decodable { var message: String? }
				var message: String?
				var details: [Detail]?
			}
			var error: Failure?
		}
		let failure = (try? JSONDecoder().decode(Envelope.self, from: body))?.error
		switch status {
		case 200..<300:
			struct Approved: Decodable { var preview: FeedPreviewDTO }
			guard let approved = try? JSONDecoder().decode(Approved.self, from: body) else {
				throw ObjectApprovalError.other("Maskin sent a reply this version can't read.")
			}
			return approved.preview.model
		case 409: throw ObjectApprovalError.changed
		case 400:
			let detail = failure?.details?.compactMap(\.message).first ?? failure?.message
			throw ObjectApprovalError.incomplete(detail)
		case 403: throw ObjectApprovalError.notAllowed
		case 404: throw ObjectApprovalError.notFound
		default: throw ObjectApprovalError.other("The server couldn't approve this draft.")
		}
	}
}

/// `preview` as the server writes it, read by hand so it maps the same on a read and on approval.
struct FeedPreviewDTO: Decodable {
	struct Recipient: Decodable { var role: String; var name: String?; var address: String? }
	struct Detail: Decodable { var label: String; var value: String }
	struct Delivery: Decodable { var state: String }
	struct Media: Decodable { var file_id: String; var name: String; var mime_type: String }
	struct Author: Decodable { var name: String?; var headline: String? }
	var kind: String
	var label: String
	var recipients: [Recipient]?
	var subject: String?
	var details: [Detail]?
	var context: String?
	var body: String
	var missing: [String]?
	var warnings: [String]?
	var content_hash: String
	var delivery: Delivery?
	var media: [Media]?
	var author: Author?
	var maxLength: Int?

	var model: ObjectPreview {
		ObjectPreview(
			kind: kind, label: label,
			recipients: (recipients ?? []).map { .init(role: $0.role, name: $0.name, address: $0.address) },
			subject: subject, details: (details ?? []).map { .init(label: $0.label, value: $0.value) },
			context: context, body: body, missing: missing ?? [], warnings: warnings ?? [], contentHash: content_hash,
			delivery: delivery.flatMap { ObjectPreview.Delivery(rawValue: $0.state) },
			media: media?.map { .init(fileId: $0.file_id, name: $0.name, mimeType: $0.mime_type) },
			author: author.map { .init(name: $0.name, headline: $0.headline) }, maxLength: maxLength)
	}
}

private struct DetailDTO: Decodable {
	var workspaceId: String
	var preview: FeedPreviewDTO?
	var object: ObjectDTO

	init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: Keys.self)
		workspaceId = try c.decode(String.self, forKey: .workspaceId)
		preview = try c.decodeIfPresent(FeedPreviewDTO.self, forKey: .preview)
		object = try ObjectDTO(from: decoder)
	}

	enum Keys: String, CodingKey { case workspaceId, preview }

	var model: ObjectDetail {
		ObjectDetail(object: object.model, workspaceId: workspaceId, preview: preview?.model)
	}
}
