import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The items of the line above an opened file card's title, in order: who made the file, what it is
/// attached to and how old it is. An item the file does not have is left out, not shown empty.
enum LinkedFileLineItems {
	static func items(_ properties: FileProperties?, creator: ActorRef?, now: Date) -> [String] {
		guard let properties else { return [] }
		var items: [String] = []
		// A file has no driver of its own, so the driver is whoever made it. An id never stands in
		// for a name: until the people are read, the item is left out.
		if let name = trimmed(creator?.name) { items.append(L10n.tr("Driver {{name}}", ["name": name])) }
		if let title = trimmed(properties.attachedTitle) { items.append(L10n.tr("Attached to {{title}}", ["title": title])) }
		if let date = properties.createdAt {
			items.append(RelativeTimeFormatter.string(for: date, now: now, style: .relative))
		}
		return items
	}

	private static func trimmed(_ text: String?) -> String? {
		let value = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		return value.isEmpty ? nil : value
	}
}

/// "Driver Strategist · Attached to Chat redesign · 49m ago": one quiet line that wraps. At the
/// largest text sizes the items stack one per line, as the object card's footer does.
struct LinkedFilePropertiesLine: View {
	let properties: FileProperties?
	let creator: ActorRef?
	@Environment(\.dynamicTypeSize) private var typeSize

	var body: some View {
		TimelineView(.everyMinute) { context in
			let items = LinkedFileLineItems.items(properties, creator: creator, now: context.date)
			if !items.isEmpty {
				Group {
					if typeSize.isAccessibilitySize {
						VStack(alignment: .leading, spacing: MaskinSpace.s1) {
							ForEach(items, id: \.self) { Text($0) }
						}
					} else {
						Text(items.joined(separator: " · "))
					}
				}
				.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
				.foregroundStyle(MaskinColor.ink4)
				.multilineTextAlignment(.leading)
				.frame(maxWidth: .infinity, alignment: .leading)
				.fixedSize(horizontal: false, vertical: true)
			}
		}
	}
}
