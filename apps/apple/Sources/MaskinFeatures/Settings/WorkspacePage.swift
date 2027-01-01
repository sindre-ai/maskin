import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

// MARK: Hosting inside the profile sheet's stack

private struct PushedInHostStackKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
	/// True when a screen is pushed onto the profile sheet's single `NavigationStack`. Such a screen
	/// must not wrap itself in a stack or add a Done button; the sheet owns both.
	var isPushedInHostStack: Bool {
		get { self[PushedInHostStackKey.self] }
		set { self[PushedInHostStackKey.self] = newValue }
	}
}

/// Wraps `content` in its own `NavigationStack` when the screen is shown standalone (a sheet,
/// a tab), and leaves it bare when it is pushed onto a host stack.
struct StandaloneStack<Content: View>: View {
	@Environment(\.isPushedInHostStack) private var pushed
	@ViewBuilder let content: Content

	var body: some View {
		if pushed { content } else { NavigationStack { content } }
	}
}

// MARK: Pushed workspace pages (Members, Integrations, Triggers, Billing, Keys)

/// One row on a pushed page: title 16/600, sub 13 in ink4, an optional trailing state (14/650) or
/// switch, and an optional leading avatar.
struct PageRowModel: Identifiable {
	enum Accessory {
		case none
		case state(PageState)
		/// A trailing check: the chosen row of a single-choice list.
		case check
		case toggle(isOn: Bool, set: (Bool) -> Void)
	}

	let id: String
	var title: String
	var subtitle: String?
	/// The subtitle is a value the person copies (a URL, a masked key): mono, truncated in the middle.
	var subtitleIsMono = false
	var avatar: (name: String, isAgent: Bool)?
	/// Working agents get the Patina ring on their avatar.
	var avatarWorking = false
	var accessory: Accessory = .none
	var showsChevron = false
	var action: (() -> Void)?
	/// A Message icon after the row (Members): its own button, so it never nests inside the row's.
	var message: MessageAction?

	struct MessageAction {
		/// "Message Sam": what VoiceOver reads.
		var label: String
		var isEnabled = true
		var action: () -> Void
	}
}

extension PageStateTone {
	var color: Color {
		switch self {
		case .active: MaskinColor.sigInk
		case .muted: MaskinColor.ink5
		case .notice: MaskinColor.noticeFg3
		case .plain: MaskinColor.ink3
		}
	}
}

/// A grouped white card of rows with hairlines between them.
struct PageCard: View {
	let rows: [PageRowModel]

	var body: some View {
		VStack(spacing: 0) {
			ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
				if index > 0 {
					Rectangle().fill(MaskinSurface.separator).frame(height: 1)
						.padding(.leading, MaskinSpace.s9)
				}
				PageRow(model: row)
			}
		}
		.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.tile, style: .continuous))
		.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.tile, style: .continuous))
	}
}

private struct PageRow: View {
	let model: PageRowModel

	var body: some View {
		HStack(spacing: 0) {
			if let action = model.action {
				Button(action: action) { content }
					.buttonStyle(.maskinPressed)
			} else {
				content
			}
			if let message = model.message { messageButton(message) }
		}
	}

	private func messageButton(_ message: PageRowModel.MessageAction) -> some View {
		Button(action: message.action) {
			Image(systemName: "message")
				.maskinSymbol(MaskinSpace.s9, weight: .semibold)
				.foregroundStyle(message.isEnabled ? MaskinColor.ink3 : MaskinColor.ink5)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.disabled(!message.isEnabled)
		.accessibilityLabel(message.label)
		.padding(.trailing, MaskinSpace.s4)
	}

	private var content: some View {
		HStack(spacing: MaskinSpace.s7) {
			if let avatar = model.avatar {
				ActorAvatar(
					name: avatar.name, kind: avatar.isAgent ? .agent : .human, size: MaskinSpace.s14,
					working: model.avatarWorking)
			}
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(model.title)
					.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: MaskinFontWeight.semibold))
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				if let subtitle = model.subtitle {
					Text(subtitle)
						.font(
							model.subtitleIsMono
								? MaskinTypeface.mono(MaskinFontSize.t12, relativeTo: .footnote)
								: MaskinTypeface.sans(MaskinFontSize.t13))
						.foregroundStyle(MaskinColor.ink4)
						.lineLimit(2)
						.truncationMode(model.subtitleIsMono ? .middle : .tail)
						.multilineTextAlignment(.leading)
				}
			}
			Spacer(minLength: MaskinSpace.s4)
			accessory
			if model.showsChevron {
				Image(systemName: "chevron.right")
					.maskinSymbol(MaskinSpace.s7, weight: .semibold)
					.foregroundStyle(MaskinColor.ink5)
					.accessibilityHidden(true)
			}
		}
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.vertical, MaskinSpace.s8)
		.frame(minHeight: MaskinSpace.touchMin)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
	}

	@ViewBuilder private var accessory: some View {
		switch model.accessory {
		case .none: EmptyView()
		case .state(let state):
			switch state.style {
			case .text:
				Text(state.text)
					.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
					.foregroundStyle(state.tone.color)
			case .status:
				// Muted words with a status dot; only a state that needs you is amber all the way.
				HStack(spacing: MaskinSpace.s3) {
					Circle().fill(state.tone.color).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
						.accessibilityHidden(true)
					Text(state.text)
						.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
						.foregroundStyle(state.tone == .notice ? state.tone.color : MaskinColor.ink4)
				}
			case .action:
				Text(state.text)
					.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
					.foregroundStyle(MaskinColor.ink)
					.padding(.horizontal, MaskinSpace.s7)
					.padding(.vertical, MaskinSpace.s2)
					.overlay(Capsule().strokeBorder(MaskinSurface.line, lineWidth: 1))
			}
		case .check:
			Image(systemName: "checkmark")
				.maskinSymbol(MaskinSpace.s8, weight: .bold)
				.foregroundStyle(MaskinColor.ink)
				.accessibilityLabel("Selected")
		case .toggle(let isOn, let set):
			Toggle(model.title, isOn: Binding(get: { isOn }, set: set))
				.labelsHidden()
				.tint(MaskinColor.sig)
		}
	}
}

/// The scaffold of a pushed page: a native large title, optional group label, cards, a footnote
/// and an optional primary button, on the ambient canvas.
struct WorkspacePage<Content: View>: View {
	let title: String
	@ViewBuilder let content: Content

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s9) { content }
				.padding(.horizontal, MaskinSpace.s9)
				.padding(.vertical, MaskinSpace.s9)
		}
		.ambientBackground()
		.foregroundStyle(MaskinColor.ink)
		.navigationTitle(title)
		#if os(iOS)
			.navigationBarTitleDisplayMode(.large)
		#endif
	}
}

/// A group header on a pushed page ("PEOPLE · 3", "MCP SERVER"): 12pt mono, the handoff's
/// section-header size (11pt is for labels inside content).
struct PageGroupLabel: View {
	let text: String
	var body: some View {
		Text(text)
			.maskinText(.microLabelLarge)
			.textCase(.uppercase)
			.foregroundStyle(MaskinColor.ink4)
			.padding(.horizontal, MaskinSpace.s2)
			.accessibilityAddTraits(.isHeader)
	}
}

struct PageFootnote: View {
	let text: String
	var body: some View {
		Text(text)
			.font(MaskinTypeface.sans(MaskinFontSize.t13))
			.foregroundStyle(MaskinColor.ink4)
			.padding(.horizontal, MaskinSpace.s7)
			.fixedSize(horizontal: false, vertical: true)
	}
}

/// A centred one-line status for loading and error states inside a page.
struct PageStatus: View {
	let text: String
	var body: some View {
		Text(text)
			.font(MaskinTypeface.sans(MaskinFontSize.t14))
			.foregroundStyle(MaskinColor.ink4)
			.frame(maxWidth: .infinity)
			.padding(.vertical, MaskinSpace.s12)
	}
}
