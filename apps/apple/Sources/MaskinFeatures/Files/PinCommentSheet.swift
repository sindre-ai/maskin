import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Which pin the comment sheet is open on.
enum FilePinTarget: Identifiable, Equatable {
	case draft
	case existing(String)

	var id: String {
		switch self {
		case .draft: "draft"
		case .existing(let id): id
		}
	}
}

/// Write or edit one pin's comment. A new pin saves on "Add comment"; an existing one can also be
/// deleted.
struct PinCommentSheet: View {
	let number: Int
	let selector: String
	let isNew: Bool
	let onSave: (String) -> Void
	let onDelete: (() -> Void)?

	@State private var text: String
	/// The shared composer (spec 7 §1: inline, no attach, no send; the sheet's button commits).
	@State private var model: ChatComposerModel
	@FocusState private var focused: Bool
	@Environment(\.dismiss) private var dismiss

	init(
		number: Int, selector: String, initialComment: String, isNew: Bool,
		onSave: @escaping (String) -> Void, onDelete: (() -> Void)?
	) {
		self.number = number
		self.selector = selector
		self.isNew = isNew
		self.onSave = onSave
		self.onDelete = onDelete
		_text = State(initialValue: initialComment)
		let model = ChatComposerModel(uploader: nil, selfActorID: "")
		model.text = initialComment
		_model = State(initialValue: model)
	}

	private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
	private var remaining: Int { FileAnnotationRules.maxComment - text.count }

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s9) {
			HStack(spacing: MaskinSpace.s5) {
				FilePinMarker(number: number, isDraft: isNew).frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
					.allowsHitTesting(false)
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text(isNew ? L10n.tr("New comment") : L10n.tr("Pin {{number}}", ["number": String(number)])).maskinText(.headline).foregroundStyle(MaskinColor.ink)
					if !selector.isEmpty {
						Text(selector).maskinText(.mono).foregroundStyle(MaskinColor.ink4).lineLimit(1)
					}
				}
				Spacer(minLength: 0)
			}

			MaskinComposer(
				model: model,
				config: MaskinComposerConfig(
					variant: .inline, placeholder: L10n.tr("Add a comment…"), showsAttach: false, showsSend: false),
				onSend: {}
			)
			.onChange(of: model.text) { _, new in
				if new.count > FileAnnotationRules.maxComment {
					model.text = String(new.prefix(FileAnnotationRules.maxComment))
				}
				text = model.text
			}

			HStack {
				if remaining < 80 {
					Text("\(remaining) left").maskinText(.caption).foregroundStyle(remaining < 0 ? MaskinColor.danger : MaskinColor.ink4)
				}
				Spacer()
			}

			Button(isNew ? LocalizedStringKey("Add comment") : LocalizedStringKey("Save")) {
				onSave(trimmed)
				dismiss()
			}
			.buttonStyle(.primaryAction)
			.disabled(trimmed.isEmpty)

			if let onDelete {
				Button(role: .destructive) {
					onDelete()
					dismiss()
				} label: {
					Text("Delete pin").maskinText(.headline).frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
				}
				.foregroundStyle(MaskinColor.danger)
			}
		}
		.padding(MaskinSpace.s11)
		.frame(maxHeight: .infinity, alignment: .top)
		.ambientBackground(showsBottom: false)
		.presentationDetents([.medium, .large])
		.presentationDragIndicator(.visible)
		.onAppear { focused = true }
	}
}
