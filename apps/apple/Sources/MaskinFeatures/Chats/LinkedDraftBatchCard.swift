import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Up to ten drafts of one message as one card: each with who it goes to, its subject and its text, and
/// one button for all of them. A text cut after two lines has to be opened first: the first tap opens
/// every cut draft and sends nothing, the next tap approves each draft at the fingerprint it showed. A
/// draft edited since is left out and named while the others go through. The agent is told once.
struct LinkedDraftBatchCard: View {
	/// The drafts as the store holds them now: a draft approved elsewhere reads Approved here too.
	let drafts: [LinkedBatchDraft]
	/// Tells the agent once, after a tap that approved at least one draft.
	var onApproved: (LinkedBatchResult) -> Void = { _ in }

	@Environment(\.linkedItems) private var store
	/// The drafts whose text is longer than the cut.
	@State private var cut: Set<String> = []
	/// The fingerprints the reader opened in full; a draft that changes underneath is cut again.
	@State private var readKey: String?
	@State private var readAt = Date.distantPast
	@State private var approving = false
	@State private var result: LinkedBatchResult?

	/// Waiting for a yes: not sent, not approved, and nothing missing.
	private var waiting: [LinkedBatchDraft] {
		drafts.filter { $0.preview.delivery != .sent && $0.preview.delivery != .approved && $0.preview.missing.isEmpty }
	}
	private var key: String { waiting.map { "\($0.objectID):\($0.preview.contentHash)" }.joined(separator: ",") }
	private var mustReadFirst: Bool { waiting.contains { cut.contains($0.objectID) } && readKey != key }
	private var settledCount: Int { drafts.count - waiting.count }

	var body: some View {
		LinkedCardChrome {
			VStack(alignment: .leading, spacing: 0) {
				head
				ForEach(drafts) { draft in
					Rectangle().fill(MaskinSurface.separator).frame(height: 1)
					row(draft)
				}
				if !waiting.isEmpty {
					Rectangle().fill(MaskinSurface.separator).frame(height: 1)
					approveButton
						.padding(.horizontal, MaskinSpace.s6)
						.padding(.vertical, MaskinSpace.s5)
				}
			}
		}
		.accessibilityElement(children: .contain)
		.accessibilityLabel(L10n.tr("{{count}} drafts", ["count": String(drafts.count)]))
	}

	private var head: some View {
		Text(
			settledCount > 0
				? L10n.tr(
					"{{count}} drafts · {{done}} done", ["count": String(drafts.count), "done": String(settledCount)])
				: L10n.tr("{{count}} drafts", ["count": String(drafts.count)])
		)
			.maskinText(.subhead).fontWeight(.semibold)
			.foregroundStyle(MaskinColor.ink)
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.horizontal, MaskinSpace.s6)
			.padding(.vertical, MaskinSpace.s5)
	}

	private func row(_ draft: LinkedBatchDraft) -> some View {
		let preview = draft.preview
		let settled = preview.delivery == .sent || preview.delivery == .approved
		return VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			HStack(spacing: MaskinSpace.s3) {
				if settled { Image(systemName: "checkmark").accessibilityHidden(true) }
				Text(draft.displayTitle)
					.maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.ink)
					.multilineTextAlignment(.leading)
				if settled {
					Text(preview.delivery == .sent ? L10n.tr("Sent") : L10n.tr("Approved, waiting for send"))
						.maskinText(.caption)
						.foregroundStyle(MaskinColor.ink4)
				}
			}
			if !settled {
				if let to = recipients(of: preview) {
					detail(label: "To", value: to)
				}
				if let subject = preview.subject, !subject.isEmpty {
					detail(label: "Subject", value: subject)
				}
				BatchDraftText(
					text: preview.body, open: readKey == key,
					onCut: { isCut in
						if isCut { cut.insert(draft.objectID) } else { cut.remove(draft.objectID) }
					})
			}
			if let note = note(for: draft) {
				Text(note)
					.maskinText(.caption)
					.foregroundStyle(MaskinColor.danger)
					.multilineTextAlignment(.leading)
					.fixedSize(horizontal: false, vertical: true)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.padding(.horizontal, MaskinSpace.s6)
		.padding(.vertical, MaskinSpace.s5)
		.accessibilityElement(children: .combine)
	}

	private func detail(label: String, value: String) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s5) {
			Text(L10n.tr(label))
				.font(MaskinTypeface.sans(MaskinFontSize.t14))
				.foregroundStyle(MaskinColor.ink5)
				.frame(width: 72, alignment: .leading)
			Text(value)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
				.foregroundStyle(MaskinColor.ink)
				.lineLimit(1)
				.truncationMode(.tail)
				.frame(maxWidth: .infinity, alignment: .leading)
		}
	}

	private func recipients(of preview: ObjectPreview) -> String? {
		let to = preview.recipients.filter { $0.role == "to" }.map(\.displayText).filter { !$0.isEmpty }
		return to.isEmpty ? nil : to.joined(separator: ", ")
	}

	/// Why a draft that is not settled was not approved by the last tap, or cannot be approved yet.
	private func note(for draft: LinkedBatchDraft) -> String? {
		let preview = draft.preview
		if preview.delivery == .sent || preview.delivery == .approved { return nil }
		if result?.changed.contains(where: { $0.objectID == draft.objectID }) == true {
			return L10n.tr("Changed after this card was shown. Not approved. Read it again.")
		}
		if result?.failed.contains(where: { $0.objectID == draft.objectID }) == true {
			return L10n.tr("Could not approve. Try again.")
		}
		if !preview.missing.isEmpty {
			return L10n.tr(
				"Cannot be approved yet. Missing: {{missing}}.", ["missing": preview.missing.joined(separator: ", ")])
		}
		return nil
	}

	private var approveButton: some View {
		let reading = mustReadFirst && !approving
		let label =
			approving
			? L10n.tr("Approving\u{2026}")
			: (reading
				? L10n.tr("Read all drafts to approve")
				: (waiting.count == 1
					? L10n.tr("Approve 1 draft") : L10n.tr("Approve all {{count}} drafts", ["count": String(waiting.count)])))
		let enabled = store != nil && !approving
		return Button(action: tap) {
			HStack(spacing: MaskinSpace.s3) {
				if approving { ProgressView().controlSize(.small).tint(MaskinSurface.onInverse) }
				Text(label)
			}
			.maskinText(.subhead).fontWeight(.semibold)
			.foregroundStyle(MaskinSurface.onInverse)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
			.background(MaskinSurface.inverse, in: Capsule())
			.opacity(enabled ? 1 : 0.4)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(!enabled)
		.accessibilityHint(
			reading
				? L10n.tr("Opens the full text of every draft. Nothing is approved yet")
				: L10n.tr("Approves the drafts exactly as shown"))
	}

	private func tap() {
		guard let store, !approving, !waiting.isEmpty else { return }
		if mustReadFirst {
			MaskinHaptics.play(.light)
			readAt = Date()
			withAnimation(MaskinMotion.standard) { readKey = key }
			return
		}
		// A tap right after the text opened is the same double tap, not a yes.
		guard Date().timeIntervalSince(readAt) >= 0.5 else { return }
		let batch = waiting
		approving = true
		Task {
			let outcome = await store.approveBatch(batch)
			result = outcome
			approving = false
			if outcome.approved.isEmpty {
				MaskinHaptics.play(.warning)
			} else {
				MaskinHaptics.play(.success)
				onApproved(outcome)
			}
		}
	}
}

/// One draft's text, cut after the channel's preview lines until the card is opened; reports whether
/// it is taller than the cut. A hidden copy with no limit measures the full height, as the single card does.
private struct BatchDraftText: View {
	let text: String
	let open: Bool
	let onCut: (Bool) -> Void
	@State private var cutHeight: CGFloat = 0
	@State private var fullHeight: CGFloat = 0

	var body: some View {
		Text(text)
			.font(MaskinTypeface.sans(MaskinFontSize.t15))
			.lineSpacing(MaskinSpace.s2)
			.foregroundStyle(MaskinColor.ink)
			.lineLimit(open ? nil : DraftCardChannel.previewLineLimit)
			.multilineTextAlignment(.leading)
			.frame(maxWidth: .infinity, alignment: .leading)
			.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { if !open { cutHeight = $0 } }
			.background(alignment: .top) {
				Text(text)
					.font(MaskinTypeface.sans(MaskinFontSize.t15))
					.lineSpacing(MaskinSpace.s2)
					.fixedSize(horizontal: false, vertical: true)
					.frame(maxWidth: .infinity, alignment: .leading)
					.hidden()
					.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
			}
			.onChange(of: fullHeight > cutHeight + 1) { _, isCut in onCut(isCut) }
			.onChange(of: cutHeight) { onCut(fullHeight > cutHeight + 1) }
	}
}
