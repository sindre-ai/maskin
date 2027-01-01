import Foundation
import MaskinAPI

/// A plain, user-facing failure of a gate-record read.
public struct GateRecordsError: Error, Equatable, Sendable {
	public var message: String
	public init(_ message: String) { self.message = message }
}

/// The three read-only routes behind the Why page.
public protocol GateRecordRemote: Sendable {
	/// `GET /api/gate-records`: recent decisions, newest first.
	func list(nobodyWatching: Bool, cursor: Int?) async throws -> GateRecordPage
	/// `GET /api/gate-records/why/:entityId`: the chain behind one object or session.
	func why(entityId: String) async throws -> GateWhyChain
	/// `GET /api/gate-records/:eventId/replay`: the decision again under today's rules. Reads only.
	func replay(eventId: Int) async throws -> GateReplayResult
}

/// Production `GateRecordRemote`. Hand-rolled over `URLSession` because the generated client does
/// not carry these routes; the credentials stay here.
public struct URLSessionGateRecords: GateRecordRemote {
	private let baseURL: URL
	private let clientSource: String
	private let credentials: MaskinCredentialsProvider
	private let session: URLSession

	static let timeout: TimeInterval = 30

	public init(
		baseURL: URL, clientSource: String, credentials: @escaping MaskinCredentialsProvider,
		session: URLSession = .shared
	) {
		self.baseURL = baseURL
		self.clientSource = clientSource
		self.credentials = credentials
		self.session = session
	}

	public func list(nobodyWatching: Bool, cursor: Int?) async throws -> GateRecordPage {
		var items: [URLQueryItem] = []
		if nobodyWatching { items.append(URLQueryItem(name: "nobody_watching", value: "true")) }
		if let cursor { items.append(URLQueryItem(name: "cursor", value: String(cursor))) }
		return try await get("api/gate-records", query: items)
	}

	public func why(entityId: String) async throws -> GateWhyChain {
		try await get("api/gate-records/why/\(entityId)")
	}

	public func replay(eventId: Int) async throws -> GateReplayResult {
		try await get("api/gate-records/\(eventId)/replay")
	}

	private func get<Answer: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> Answer {
		guard let creds = await credentials(), let workspace = creds.workspaceId else {
			throw GateRecordsError(L10n.tr("Sign in again to see this."))
		}
		let request = try Self.request(
			path: path, query: query, baseURL: baseURL, clientSource: clientSource, apiKey: creds.apiKey,
			workspace: workspace)
		let data: Data
		let response: URLResponse
		do {
			(data, response) = try await session.data(for: request)
		} catch {
			throw GateRecordsError(L10n.tr("Couldn't reach the server. Check your connection."))
		}
		guard let http = response as? HTTPURLResponse else {
			throw GateRecordsError(L10n.tr("Couldn't load the record."))
		}
		guard (200..<300).contains(http.statusCode) else {
			throw GateRecordsError(Self.message(status: http.statusCode))
		}
		do {
			return try JSONDecoder().decode(Answer.self, from: data)
		} catch {
			throw GateRecordsError(L10n.tr("The server's answer could not be read."))
		}
	}

	static func request(
		path: String, query: [URLQueryItem], baseURL: URL, clientSource: String, apiKey: String,
		workspace: String
	) throws -> URLRequest {
		var components = URLComponents(
			url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)
		if !query.isEmpty { components?.queryItems = query }
		guard let url = components?.url else { throw GateRecordsError(L10n.tr("Couldn't load the record.")) }
		var request = URLRequest(url: url)
		request.httpMethod = "GET"
		request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
		request.setValue(workspace, forHTTPHeaderField: "X-Workspace-Id")
		request.setValue(clientSource, forHTTPHeaderField: "X-Client-Source")
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.timeoutInterval = timeout
		return request
	}

	static func message(status: Int) -> String {
		switch status {
		case 401: L10n.tr("Sign in again to see this.")
		case 404: L10n.tr("No record with that number.")
		default: L10n.tr("Couldn't load the record.")
		}
	}
}
