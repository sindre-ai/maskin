import MaskinCore
import UserNotifications

#if os(iOS)
	import UIKit
#elseif os(watchOS)
	import WatchKit
#endif

/// Carries out a tap on one of a decision notification's action buttons, then updates what the
/// user sees. The write itself is `NotificationActionHandler` (UI-free, unit-tested); this file
/// is only the UserNotifications side: registering the fallback category, re-posting the
/// notification as a confirmation or an error, and the haptic.
///
/// There is NO undo window here, unlike the For You card: a button on a notification is an
/// explicit tap and the user may not have the app on screen to cancel from, so it sends at once.
///
/// iOS removes a notification the moment one of its actions is chosen, so "keep the notification
/// on failure" means posting it again (same identifier, same category, so its buttons are still
/// there for a retry) with the reason added.
struct NotificationActionRunner: Sendable {
	/// What a tap resolved to, for the delegate.
	enum Resolution: Sendable {
		/// Not ours (default tap, dismiss, an unknown action): the delegate's usual handling.
		case notHandled
		/// The "Open" button: the delegate opens the deep link.
		case open
		case handled
	}

	private let handler: NotificationActionHandler

	init(handler: NotificationActionHandler) { self.handler = handler }

	static func production() -> NotificationActionRunner {
		let raw = Bundle.main.object(forInfoDictionaryKey: "MaskinAPIBaseURL") as? String
		let baseURL = raw.flatMap(URL.init(string:)) ?? URL(string: "https://maskin.io")!
		#if os(macOS)
			let source = "macos"
		#elseif os(watchOS)
			let source = "watchos"
		#else
			let source = "ios"
		#endif
		return NotificationActionRunner(
			handler: .production(
				baseURL: baseURL, clientSource: source, secrets: KeychainSecretStore()))
	}

	func run(_ response: UNNotificationResponse) async -> Resolution {
		let request = response.notification.request
		guard let payload = PushDecisionPayload(userInfo: request.content.userInfo),
			let kind = NotificationActionPlan.choice(for: response.actionIdentifier, in: payload)
		else { return await runChatReply(response) }
		if case .open = kind { return .open }

		let text = (response as? UNTextInputNotificationResponse)?.userText
		let outcome = await handler.perform(kind, userText: text, payload: payload)
		await present(outcome, original: request)
		// The answer changes what the widgets list. Immediate, not debounced: this process may be
		// suspended again within seconds of the action finishing.
		#if os(iOS) || os(watchOS)
			SystemWidgetReloader().reload()
		#endif
		return .handled
	}

	/// A reply typed on a chat push (category `maskin.chat`): the same handler, the same budget and
	/// the same re-post-on-failure as a decision reply, sending into the chat the push names.
	private func runChatReply(_ response: UNNotificationResponse) async -> Resolution {
		let request = response.notification.request
		guard request.content.categoryIdentifier == PushChatReplyPayload.category,
			response.actionIdentifier == NotificationActionPlan.replyIdentifier,
			let payload = PushChatReplyPayload(userInfo: request.content.userInfo)
		else { return .notHandled }
		let text = (response as? UNTextInputNotificationResponse)?.userText
		let outcome = await handler.performChatReply(text: text, payload: payload)
		await present(outcome, original: request)
		return .handled
	}

	private func present(_ outcome: NotificationActionOutcome, original: UNNotificationRequest) async {
		let center = UNUserNotificationCenter.current()
		let content = UNMutableNotificationContent()
		content.title = original.content.title
		content.threadIdentifier = original.content.threadIdentifier
		content.userInfo = original.content.userInfo
		let level: NotificationRepost.Level
		switch original.content.interruptionLevel {
		case .timeSensitive, .critical: level = .timeSensitive
		case .passive: level = .passive
		default: level = .active
		}
		let repost = NotificationRepost(
			outcome: outcome, originalCategory: original.content.categoryIdentifier,
			originalLevel: level)
		content.body = repost.body
		if let category = repost.categoryIdentifier { content.categoryIdentifier = category }
		if repost.keepsSound { content.sound = original.content.sound }
		switch repost.level {
		case .passive: content.interruptionLevel = .passive
		case .active: content.interruptionLevel = .active
		case .timeSensitive: content.interruptionLevel = .timeSensitive
		}
		let success = repost.success
		// Same identifier replaces the delivered notification instead of stacking a second one.
		let replacement = UNNotificationRequest(identifier: original.identifier, content: content, trigger: nil)
		center.removeDeliveredNotifications(withIdentifiers: [original.identifier])
		try? await center.add(replacement)
		await Self.haptic(success: success)
	}

	/// Only perceptible when the app is on screen; from the lock screen iOS has already played
	/// its own tap feedback and a background process may not drive the Taptic Engine.
	@MainActor private static func haptic(success: Bool) {
		#if os(iOS)
			guard UIApplication.shared.applicationState == .active else { return }
			UINotificationFeedbackGenerator().notificationOccurred(success ? .success : .error)
		#elseif os(watchOS)
			WKInterfaceDevice.current().play(success ? .success : .failure)
		#endif
	}

	/// The fixed categories the server names in `aps.category`: the one every decision push names
	/// (if the service extension could not swap in the per-notification one, the user still gets a
	/// Reply field) and the chat push's Reply field. They are MERGED into the registered set because
	/// `setNotificationCategories` replaces everything, including the extension's dynamic ones.
	static func registerFallbackCategory() {
		let center = UNUserNotificationCenter.current()
		#if os(watchOS)
			// `PushCategories` is not built for watchOS (its category initialiser is unavailable),
			// and a chat reply is not on the watch: the decision fallback alone.
			let fixed = [
				UNNotificationCategory(
					identifier: PushDecisionPayload.category,
					actions: [
						UNTextInputNotificationAction(
							identifier: NotificationActionPlan.replyIdentifier, title: L10n.tr("Reply"), options: [],
							textInputButtonTitle: L10n.tr("Send"), textInputPlaceholder: L10n.tr("Reply")),
						UNNotificationAction(
							identifier: NotificationActionPlan.openIdentifier, title: L10n.tr("Open"),
							options: [.foreground]),
					], intentIdentifiers: [], options: [])
			]
		#else
			let fixed = [PushCategories.fallback(), PushCategories.chatReply()]
		#endif
		center.getNotificationCategories { existing in
			// Nothing missing: do not write at all. `set` replaces the whole set, so every write is a
			// chance to clobber a dynamic category the extension registered between our read and our
			// write; skipping it narrows that race to the very first launch.
			var merged = existing
			var missing = false
			for category in fixed where !merged.contains(where: { $0.identifier == category.identifier }) {
				merged.insert(category)
				missing = true
			}
			if missing { center.setNotificationCategories(merged) }
		}
	}
}
