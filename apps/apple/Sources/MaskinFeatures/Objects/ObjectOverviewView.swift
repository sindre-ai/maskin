import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Overview page body, under the pinned header: the description (always in full, never
/// folded, with a quiet placeholder when empty), the evidence (pages and PDFs this object produced), the properties
/// (always: status, owner, priority, due, dates, then any workspace fields), the ask (decision
/// card, when one waits on the reader) below them, and a "Latest" row that jumps to
/// Activity. Stateless apart from the store it reads.
struct ObjectOverviewView<Decision: View>: View {
	let store: ObjectDetailStore
	let object: WorkObject
	var onShowActivity: () -> Void = {}
	@ViewBuilder var decision: () -> Decision

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s8) {
			// How often the agent ran on its own today and why it last stopped (tasks and bets).
			if let line = store.continuation?.line {
				Text(line)
					.maskinText(.caption)
					.foregroundStyle(MaskinColor.ink3)
					.frame(maxWidth: .infinity, alignment: .leading)
			}
			// A social post draft shows as its network draws it, with its pictures, above the description
			// that holds the copy and its header.
			if let preview = store.postPreview, let network = preview.postNetwork {
				VStack(alignment: .leading, spacing: MaskinSpace.s4) {
					SocialPostCardView(preview: preview, network: network) {
						Text(preview.body)
							.font(MaskinTypeface.sans(MaskinFontSize.t15))
							.lineSpacing(MaskinSpace.s2)
							.foregroundStyle(MaskinColor.ink)
							.frame(maxWidth: .infinity, alignment: .leading)
					}
					ObjectPreviewMetaView(rows: [], missing: [], warnings: preview.warnings)
				}
			}
			// With the post card showing, the card is the one place the post reads, so the
			// description folds under Item notes, closed until opened.
			if store.postPreview?.postNetwork != nil {
				DisclosureGroup("Item notes") {
					description
						.padding(.top, MaskinSpace.s5)
				}
			} else {
				VStack(alignment: .leading, spacing: MaskinSpace.s5) {
					SectionHeader(L10n.tr("Description"))
					description
				}
			}
			OutcomesSection(outputs: store.outcomes, sourceName: object.displayTitle)
			ObjectPropertiesCard(store: store, object: object)
			decision()
			if let latest = store.latest {
				LatestRow(
					who: store.authorName(for: latest), what: ActivityGrouping.summary(of: latest), date: latest.date,
					action: onShowActivity)
			}
		}
	}

	/// The description card: the body in full, or a quiet placeholder when empty.
	private var description: some View {
		Group {
			if let content = object.content, !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
				MarkdownContent(content, style: .description)
					#if os(iOS) || os(macOS)
					.textSelection(.enabled)
					#endif
					.fixedSize(horizontal: false, vertical: true)
			} else {
				Text("No description yet.")
					.maskinText(.subhead)
					.foregroundStyle(MaskinColor.ink4)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.vertical, MaskinSpace.s9)
		.background(
			MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
	}
}

/// "Latest · **Forge** moved status to active · 2h ›" — the newest event, as a door to Activity.
struct LatestRow: View {
	let who: String
	let what: String
	let date: Date?
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			HStack(spacing: MaskinSpace.s5) {
				Text("Latest")
					.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold, relativeTo: .footnote))
					.foregroundStyle(MaskinColor.ink5)
				(Text(who).fontWeight(.semibold) + Text(" ") + Text(what))
					.font(MaskinTypeface.sans(MaskinFontSize.t14, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.ink2)
					.lineLimit(1)
					.truncationMode(.tail)
					.frame(maxWidth: .infinity, alignment: .leading)
				RelativeTime(date, style: .compact)
					.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
					.foregroundStyle(MaskinColor.ink5)
				Image(systemName: "chevron.right")
					.maskinSymbol(MaskinFontSize.t12, weight: .bold)
					.foregroundStyle(MaskinColor.ink5)
			}
			.padding(.leading, MaskinSpace.s9)
			.padding(.trailing, MaskinSpace.s8)
			.frame(minHeight: MaskinSpace.touchMin + MaskinSpace.s4)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel("Latest: \(who) \(what). Opens activity")
	}
}

/// The object's properties as a quiet key/value card: status, owner, priority, due and the
/// dates, then the workspace fields that have no chip of their own (effort, area…). Internal
/// keys (leading underscore, bookkeeping) stay hidden, and an actor id reads as the person's or
/// agent's name, never the id.
struct ObjectPropertiesCard: View {
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	let store: ObjectDetailStore
	let object: WorkObject
	@State private var showAll = false
	@State private var pickingDue = false
	@State private var addingProperty = false
	@State private var schema: SchemaStore?
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@Environment(\.openURL) private var openURL
	@Environment(\.canPlaceCalls) private var canPlaceCalls
	@Environment(\.showToast) private var showToast

	private static var preview: Int { 6 }

	/// "due_date" -> "Due date", "estimatedEffort" -> "Estimated effort".
	static func label(for key: String) -> String {
		var words = ""
		for ch in key {
			if ch == "_" || ch == "-" {
				words.append(" ")
			} else if ch.isUppercase, !words.isEmpty, words.last != " " {
				words.append(" ")
				words.append(contentsOf: ch.lowercased())
			} else {
				words.append(ch)
			}
		}
		return words.prefix(1).uppercased() + words.dropFirst()
	}

	/// "Tomorrow · 5 Nov", "3 days ago · 12 Oct".
	static func dueText(_ date: Date, now: Date = Date()) -> String {
		let relative = RelativeDateTimeFormatter()
		relative.locale = UIFormat.locale
		relative.dateTimeStyle = .named
		let phrase = relative.localizedString(for: date, relativeTo: now)
		return "\(phrase.prefix(1).uppercased() + phrase.dropFirst()) · \(UIFormat.date(date, .dateTime.day().month(.abbreviated)))"
	}

	/// Metadata keys a person or company keeps a phone number under.
	private static let phoneKeys: Set<String> = ["phone", "phone_number", "phonenumber", "mobile", "telephone", "tel"]

	/// The `tel:` link for a person's or company's phone field; nil for any other row or an empty field.
	private func callURL(for row: (key: String, label: String, value: String)) -> URL? {
		guard ["person", "company"].contains(ObjectTypeCatalog.canonical(object.type)),
			Self.phoneKeys.contains(row.key.lowercased())
		else { return nil }
		return PhoneNumberLink.url(for: row.value)
	}

	/// Tap: the system Call confirmation. Where this device cannot call, copy the number instead.
	private func call(_ url: URL) {
		if canPlaceCalls {
			openURL(url)
		} else {
			copyNumber(url)
		}
	}

	private func copyNumber(_ url: URL) {
		MarkdownClipboard.copy(PhoneNumberLink.dialString(of: url))
		showToast?(L10n.tr("Copied"))
	}

	private var rows: [(key: String, label: String, value: String)] {
		let chipped = Set([ObjectDetailStore.priorityKey] + ObjectDetailStore.dueKeys)
		var core: [(key: String, value: String?)] = [
			("Status", MaskinStatus.sentenceLabel(for: object.status)),
			("Owner", store.ownerName),
			("Priority", store.priority.map { ObjectHeaderPriority.localized($0) ?? $0.capitalized }),
			("Due", store.dueDate.map { Self.dueText($0) }),
			("Created", object.createdAt.map { UIFormat.date($0) }),
			("Last updated", object.updatedAt.map { UIFormat.date($0) }),
		]
		core.removeAll { ($0.value ?? "").isEmpty }
		let extra = object.metadata
			.filter { !$0.key.hasPrefix("_") && $0.key != "previous_status" && !$0.value.isEmpty && !chipped.contains($0.key) }
			.sorted { $0.key < $1.key }
			.map { (key: $0.key, label: Self.label(for: $0.key), value: store.directory.name(for: $0.value) ?? $0.value) }
		return core.map { (key: $0.key, label: L10n.tr($0.key), value: $0.value ?? "") } + extra
	}

	var body: some View {
		let all = rows
		if !all.isEmpty {
			VStack(alignment: .leading, spacing: MaskinSpace.s5) {
				SectionHeader(L10n.tr("Properties"))
				VStack(spacing: MaskinSpace.s6) {
					ForEach(showAll ? all : Array(all.prefix(Self.preview)), id: \.key) { row in
						HStack(alignment: .firstTextBaseline) {
							Text(row.label)
								.foregroundStyle(MaskinColor.ink4)
							Spacer(minLength: MaskinSpace.s7)
							if let url = callURL(for: row) {
								Button { call(url) } label: {
									Label(row.value, systemImage: "phone")
										.foregroundStyle(MaskinColor.ink)
										.multilineTextAlignment(.trailing)
										.frame(minHeight: MaskinSpace.touchMin, alignment: .trailing)
								}
								.buttonStyle(.maskinPressed)
								.contextMenu { Button("Copy", systemImage: "doc.on.doc") { copyNumber(url) } }
								.accessibilityHint("Calls this number")
							} else {
								Text(row.value).foregroundStyle(MaskinColor.ink).multilineTextAlignment(.trailing)
							}
						}
						.maskinText(.subhead)
					}
					if store.dueDate == nil {
						HStack(alignment: .firstTextBaseline) {
							Text("Due").foregroundStyle(MaskinColor.ink5)
							Spacer(minLength: MaskinSpace.s7)
							Button("Add") { pickingDue = true }
								.foregroundStyle(MaskinColor.ink4)
								.frame(minHeight: MaskinSpace.touchMin, alignment: .trailing)
						}
						.maskinText(.subhead)
					}
					if let schema, schema.canEdit {
						Button { addingProperty = true } label: {
							Label("Add property", systemImage: "plus")
								.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
						}
						.maskinText(.subhead)
						.foregroundStyle(MaskinColor.ink3)
					}
					if all.count > Self.preview {
						Button(showAll ? L10n.tr("Show fewer") : L10n.tr("Show all {{count}}", ["count": String(all.count)])) {
							withAnimation(reduceMotion ? nil : MaskinMotion.standard) { showAll.toggle() }
						}
						.maskinText(.subhead)
						.foregroundStyle(MaskinColor.ink4)
						.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
					}
				}
				.padding(MaskinSpace.s9)
				.frame(maxWidth: .infinity, alignment: .leading)
				.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
			}
			.sheet(isPresented: $pickingDue) {
				DuePickerSheet(date: nil) { date in Task { await store.setDueDate(date) } }
			}
			.task {
				if schema == nil, let environment = runtime?.environment {
					schema = SettingsServices(environment: environment).schemaStore()
				}
			}
			.sheet(isPresented: $addingProperty) {
				if let schema { AddPropertySheet(store: store, schema: schema, type: object.type) }
			}
		}
	}
}
