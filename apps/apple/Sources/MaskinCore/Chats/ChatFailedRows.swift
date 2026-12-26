import Foundation

/// One refused send as it sits on disk: the payload plus why the server turned it down. The file
/// shape older builds wrote, so a person upgrading keeps their unsent words.
struct FailedRow: Codable, Sendable {
	var payload: ChatSendPayload
	var reason: String

	init(_ row: PendingChatSend) {
		payload = ChatSendPayload(
			clientID: row.id, conversationID: row.conversationID, content: row.content,
			metadata: row.metadata, afterServerID: row.afterServerID, createdAt: row.createdAt,
			thread: row.thread)
		if case .failed(let message) = row.state { reason = message } else { reason = L10n.tr("Not sent") }
	}

	var pending: PendingChatSend {
		PendingChatSend(
			id: payload.clientID, conversationID: payload.conversationID, content: payload.content,
			metadata: payload.metadata, afterServerID: payload.afterServerID,
			createdAt: payload.createdAt, state: .failed(reason), thread: payload.thread)
	}
}

/// What the background load hands back to the queue.
struct FailedLoad: Sendable {
	/// At most the memory limit, oldest first.
	var rows: [FailedRow]
	/// Whether older rows wait in the overflow file.
	var hasOlder: Bool
}

/// The failed-send file (the newest rows, a JSON array, the shape older builds wrote) and the
/// overflow file beside it (older rows, one JSON object per line).
///
/// The failed queue keeps every message the server refused, so it can grow without bound. Only the
/// newest few sit in memory; the rest wait in the overflow file and come back as rows are retried
/// or deleted. Nothing is ever discarded: a row leaves a file only after it is safely in the other.
///
/// Every touch of the overflow file takes the lock, and the lock is only held for work that is
/// small: appending a line, or reading a few lines off the end. The load and the refill that call
/// into it run off the main thread.
final class FailedOverflow: @unchecked Sendable {
	let url: URL
	private let lock = NSLock()

	init(beside windowFile: URL) {
		url = Self.url(beside: windowFile)
	}

	static func url(beside windowFile: URL) -> URL {
		windowFile.deletingPathExtension().appendingPathExtension("older.jsonl")
	}

	/// Whether any row is waiting. Reads the size only, never the content.
	var hasRows: Bool {
		lock.lock()
		defer { lock.unlock() }
		let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
		let size = (attributes?[.size] as? NSNumber)?.intValue ?? 0
		return size > 0
	}

	/// Add rows to the end (they are newer than everything already here). False when they could
	/// not be written, so the caller keeps them in memory instead of losing them.
	func append(_ rows: [FailedRow]) -> Bool {
		guard !rows.isEmpty else { return true }
		let encoder = JSONEncoder()
		var blob = Data()
		for row in rows {
			// Compact JSON never contains a raw newline (one inside a string is escaped), so a
			// newline is a safe row separator.
			guard let line = try? encoder.encode(row) else { return false }
			blob.append(line)
			blob.append(0x0A)
		}
		lock.lock()
		defer { lock.unlock() }
		do {
			try FileManager.default.createDirectory(
				at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
			if FileManager.default.fileExists(atPath: url.path) {
				let handle = try FileHandle(forWritingTo: url)
				defer { try? handle.close() }
				try handle.seekToEnd()
				try handle.write(contentsOf: blob)
			} else {
				try blob.write(to: url, options: .atomic)
			}
			return true
		} catch {
			return false
		}
	}

	/// What a look at the end of the file found: the newest rows (oldest first) and where they
	/// start and how long they are, so the exact bytes can be removed once they are safe elsewhere.
	struct Taken: Sendable {
		var rows: [FailedRow]
		var offset: Int
		var length: Int
	}

	/// Read up to `count` rows off the end without removing them. A line that cannot be read is
	/// skipped over.
	func peekNewest(_ count: Int) -> Taken {
		lock.lock()
		defer { lock.unlock() }
		guard count > 0, let data = try? Data(contentsOf: url, options: .mappedIfSafe), !data.isEmpty else {
			return Taken(rows: [], offset: 0, length: 0)
		}
		let decoder = JSONDecoder()
		var rows: [FailedRow] = []
		let end = data.endIndex
		var cut = end
		while rows.count < count, cut > data.startIndex {
			var stop = cut
			if data[stop - 1] == 0x0A { stop -= 1 }
			var start = stop
			while start > data.startIndex, data[start - 1] != 0x0A { start -= 1 }
			if start < stop, let row = try? decoder.decode(FailedRow.self, from: data[start..<stop]) {
				rows.append(row)
			}
			cut = start
		}
		return Taken(rows: rows.reversed(), offset: cut - data.startIndex, length: end - cut)
	}

	/// Remove the bytes a `peekNewest` returned, once its rows are saved in the window file. Lines
	/// appended since the look are kept.
	func remove(_ taken: Taken) {
		guard taken.length > 0 else { return }
		lock.lock()
		defer { lock.unlock() }
		guard let handle = try? FileHandle(forUpdating: url) else { return }
		defer { try? handle.close() }
		do {
			try handle.seek(toOffset: UInt64(taken.offset + taken.length))
			let newer = try handle.readToEnd() ?? Data()
			try handle.truncate(atOffset: UInt64(taken.offset))
			if !newer.isEmpty {
				try handle.seek(toOffset: UInt64(taken.offset))
				try handle.write(contentsOf: newer)
			}
			if taken.offset == 0, newer.isEmpty { try? FileManager.default.removeItem(at: url) }
		} catch {
			// Leaving the rows in both files is safe: the refill skips an id it already holds.
		}
	}

	func delete() {
		lock.lock()
		defer { lock.unlock() }
		try? FileManager.default.removeItem(at: url)
	}
}

enum FailedRowsFile {
	/// Read the window file, off the main thread. A file that is missing or that this build cannot
	/// read is an empty list. When an older build left more rows than the memory limit, the oldest
	/// move to the overflow file first, and the window file is rewritten only after that worked.
	static func load(window: URL, overflow: FailedOverflow, limit: Int) -> FailedLoad {
		guard let data = try? Data(contentsOf: window, options: .mappedIfSafe),
			var rows = try? JSONDecoder().decode([FailedRow].self, from: data)
		else { return FailedLoad(rows: [], hasOlder: overflow.hasRows) }
		if rows.count > limit {
			let extra = Array(rows.prefix(rows.count - limit))
			if overflow.append(extra) {
				rows.removeFirst(extra.count)
				write(rows, to: window)
			}
		}
		return FailedLoad(rows: rows, hasOlder: overflow.hasRows)
	}

	/// Replace the window file with these rows, or remove it when there are none.
	static func write(_ rows: [FailedRow], to url: URL, fileManager: FileManager = .default) {
		do {
			if rows.isEmpty {
				try? fileManager.removeItem(at: url)
				return
			}
			try fileManager.createDirectory(
				at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
			try JSONEncoder().encode(rows).write(to: url, options: .atomic)
		} catch {
			// Best effort: the in-memory list still serves this launch.
		}
	}
}
