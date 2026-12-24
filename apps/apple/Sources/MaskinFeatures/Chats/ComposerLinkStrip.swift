import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The strip above the message box for the link the selection sits in: the address with Open, Edit and Remove.
/// It opens after an address is pasted over words, closes after 5 seconds (not while the address is being edited),
/// and the host closes it when the selection leaves the link. Edit swaps the address for a field with Apply and
/// Remove link. Buttons are 44pt so a thumb hits them.
struct ComposerLinkStrip: View {
	let address: String
	/// Opens the address outside the app.
	let onOpen: () -> Void
	/// Points the link at the typed address. False when it is not one, and the strip says so.
	let onApply: (String) -> Bool
	/// The words stay, the link goes.
	let onRemove: () -> Void
	let onClose: () -> Void

	@State private var editing = false
	@State private var draft = ""
	@State private var invalid = false
	@FocusState private var fieldFocused: Bool

	/// How long the strip stays after a paste.
	static let seconds = 5

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			if editing { editRow } else { viewRow }
			if invalid {
				Text("Enter a web address or an email link.")
					.maskinText(.caption).foregroundStyle(MaskinColor.danger)
					.padding(.horizontal, MaskinSpace.s5)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .contain)
		.accessibilityLabel("Link")
		// Closes itself, but never while the address is being edited. A new address starts the count again.
		.task(id: "\(editing)|\(address)") {
			guard !editing else { return }
			try? await Task.sleep(for: .seconds(Self.seconds))
			if !Task.isCancelled { onClose() }
		}
	}

	// MARK: View

	private var viewRow: some View {
		HStack(spacing: 0) {
			Image(systemName: "link")
				.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
				.foregroundStyle(MaskinColor.ink4)
				.padding(.leading, MaskinSpace.s5)
				.padding(.trailing, MaskinSpace.s4)
				.accessibilityHidden(true)
			Text(address)
				.font(MaskinTypeface.mono(MaskinFontSize.t13, relativeTo: .footnote))
				.foregroundStyle(MaskinColor.ink2)
				.lineLimit(1).truncationMode(.middle)
				.frame(maxWidth: .infinity, alignment: .leading)
			button("arrow.up.right", label: "Open link") { onOpen() }
			button("pencil", label: "Edit link") {
				draft = address
				invalid = false
				editing = true
				fieldFocused = true
			}
			button("xmark", label: "Remove link", action: remove)
		}
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btnLg, style: .continuous))
	}

	private func button(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
		Button {
			MaskinHaptics.play(.selection)
			action()
		} label: {
			Image(systemName: symbol)
				.maskinSymbol(MaskinFontSize.t15, weight: .semibold)
				.foregroundStyle(MaskinColor.ink3)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(Text(LocalizedStringKey(label)))
	}

	// MARK: Edit

	private var editRow: some View {
		HStack(spacing: MaskinSpace.s2) {
			TextField("Paste or type a link", text: $draft)
				.font(MaskinTypeface.mono(MaskinFontSize.t13, relativeTo: .footnote))
				.autocorrectionDisabled()
				#if os(iOS)
				.textInputAutocapitalization(.never)
				.keyboardType(.URL)
				#endif
				.submitLabel(.done)
				.focused($fieldFocused)
				.onSubmit(apply)
				.padding(.horizontal, MaskinSpace.s5)
				.frame(minHeight: MaskinSpace.touchMin)
				.accessibilityLabel("Link address")
			textButton("Remove link", tint: MaskinColor.danger, action: remove)
			textButton("Apply", tint: MaskinColor.sigInk, bold: true, action: apply)
		}
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btnLg, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.btnLg, style: .continuous)
				.strokeBorder(invalid ? MaskinColor.danger : Color.clear, lineWidth: 1))
	}

	private func textButton(_ title: String, tint: Color, bold: Bool = false, action: @escaping () -> Void) -> some View {
		Button {
			MaskinHaptics.play(.selection)
			action()
		} label: {
			Text(LocalizedStringKey(title)).maskinText(.caption).fontWeight(bold ? .semibold : .regular).foregroundStyle(tint)
				.padding(.horizontal, MaskinSpace.s4)
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(Text(LocalizedStringKey(title)))
	}

	private func remove() {
		onRemove()
		AccessibilityNotification.Announcement(L10n.tr("Link removed.")).post()
	}

	private func apply() {
		if onApply(draft) {
			invalid = false
			editing = false
			AccessibilityNotification.Announcement(L10n.tr("Link updated to {{address}}.", ["address": LinkAddress.normalized(draft) ?? draft])).post()
		} else {
			invalid = true
		}
	}
}
