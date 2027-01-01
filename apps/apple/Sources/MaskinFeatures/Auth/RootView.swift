import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

#if os(iOS)
	import UIKit
#endif

/// App root: login when signed out, the shell otherwise. Also drives the runtime: restores the
/// stored session, loads workspaces after sign-in, points the event stream and the notification
/// inbox at the selected workspace, and routes deep links (held until signed in).
public struct RootView: View {
	private let environment: AppEnvironment
	@Environment(\.scenePhase) private var scenePhase
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@State private var runtime: AppRuntime
	/// Names and kinds for the in-app links that appear in markdown (chat messages, comments).
	@State private var links: InternalLinkDirectory
	/// Thumbnails for the photos attached to chat messages.
	@State private var chatImages: ChatImageLoader
	@State private var attachmentDownloader: AttachmentDownloader
private let onRuntimeReady: (AppRuntime) -> Void
	/// Resolves the seeded Chief of Staff conversation's id for the signed-in workspace, if one
	/// exists. The first-use screen offers "Open the welcome chat" only when this returns an id.
	/// `nil` (the default) means For You is the only landing; the shell wires this when it can.
	private let welcomeConversationId: (@MainActor () async -> String?)?
	/// The actor whose first-use screen is showing (a sign-up made it pending), else `nil`.
	@State private var firstUseActorId: String?
	@State private var welcomeChatId: String?
	@State private var isRetryingWorkspace = false
	/// Reloads the home/lock-screen widgets on sign-in, sign-out, workspace switch and backgrounding.
	@State private var widgetReloader = makeWidgetReloader()
	/// Workspace invitation links: holds the token across sign-in and relaunch, presents the screen.
	@State private var invites: InviteCoordinator
	/// Opt-in Face ID / Touch ID / passcode lock (Settings → Security). Off by default.
	@State private var appLock: AppLockController
	/// The short confirmation ("Copied") any screen can ask for through the environment.
	@State private var toast: String?
	/// The language the screens are shown in (Settings, then the phone's). Setting the locale below
	/// makes every `Text("literal")` look itself up in that language.
	@State private var language: UILanguageStore
	/// Follow device (default), Light or Dark, set from the account menu's Appearance row.
	@AppStorage(AppearancePreference.storageKey) private var appearance: AppearancePreference = .system
	#if os(iOS)
		/// Covers sheets too, which a SwiftUI overlay on this view cannot.
		@State private var appLockWindow: AppLockWindowPresenter
	#endif

	/// `push` is the platform's registrar (built by the app target); `onRuntimeReady` hands the
	/// app delegate the runtime's router so notification taps reach it.
	public init(
		environment: AppEnvironment, push: PushRegistrar? = nil,
		onRuntimeReady: @escaping (AppRuntime) -> Void = { _ in },
		welcomeConversationId: (@MainActor () async -> String?)? = nil,
		appLock: AppLockController? = nil
	) {
		self.environment = environment
		self.welcomeConversationId = welcomeConversationId
		self.onRuntimeReady = onRuntimeReady
		let lock = appLock ?? AppLockController(authenticator: LocalAuthenticator())
		_appLock = State(initialValue: lock)
		#if os(iOS)
			_appLockWindow = State(initialValue: AppLockWindowPresenter(
					lock: lock, workspaceName: { [environment] in environment.workspaces.selected?.name }))
		#endif
		_language = State(initialValue: UILanguageStore.shared)
		_runtime = State(initialValue: AppRuntime(environment: environment, push: push))
		_invites = State(initialValue: Self.makeInvites(environment))
		_chatImages = State(
			initialValue: ChatImageLoader(
				files: APIFilesRemote(client: environment.client, credentials: environment.auth.credentialsProvider)))
		_attachmentDownloader = State(
			initialValue: AttachmentDownloader(
				remote: APIFilesRemote(
					client: environment.client, credentials: environment.auth.credentialsProvider,
					baseURL: environment.baseURL, clientSource: environment.clientSource)))
		_links = State(
			initialValue: InternalLinkDirectory(
				store: { [weak environment] in environment.flatMap { LinkedItemStores.store(for: $0) } },
				github: { [weak environment] in environment.flatMap { GitHubPreviewStores.store(for: $0) } }))
	}

	private var languageHTTP: SettingsHTTP {
		SettingsHTTP(
			baseURL: environment.baseURL, clientSource: environment.clientSource,
			credentials: environment.auth.credentialsProvider)
	}

	/// Named on the lock screen ("Use Face ID to open Værksted.").
	private var lockWorkspaceName: String? { environment.workspaces.selected?.name }

	public var body: some View {
		let auth = environment.auth
		Group {
			if let session = auth.session {
				if firstUseActorId == session.actorId {
					firstUse(session: session, auth: auth)
				} else if environment.workspaces.hasNoWorkspaces {
					NoWorkspacesView(environment: environment, runtime: runtime)
				} else {
					MainShell(environment: environment, runtime: runtime)
				}
			} else {
				AuthView(environment: environment)
			}
		}
		.preferredColorScheme(appearance.colorScheme)
		.environment(\.locale, language.locale)
		.animation(reduceMotion ? nil : .default, value: auth.session != nil)
		.animation(reduceMotion ? nil : .snappy, value: toast)
		.appLockCover(appLock, workspaceName: lockWorkspaceName)
		.environment(appLock)
		.onChange(of: auth.session != nil, initial: true) { _, hasSession in
			appLock.sessionChanged(hasSession: hasSession)
		}
		#if os(iOS)
			.task { appLockWindow.start() }
		#endif
		.onChange(of: auth.session?.actorId, initial: true) { _, id in
			firstUseActorId = id.flatMap { auth.firstUse.isPending(actorId: $0) ? $0 : nil }
		}
		.task(id: firstUseActorId) {
			welcomeChatId = firstUseActorId == nil ? nil : await welcomeConversationId?()
		}
		.handlesDeepLinks(
			runtime.router, intercept: { invites.open($0) }, connect: { runtime.presentDeviceSignIn(code: $0) }
		) { runtime.present($0) }
		.onChange(of: auth.session?.actorId, initial: true) { _, id in
			if id == nil { invites.signedOut() } else { invites.resume(isSignedIn: true) }
		}
		.sheet(isPresented: $invites.isPresented) {
			if let store = invites.store {
				InviteView(
					store: store, onFinish: { invites.finish() },
					onSignIn: { invites.dismiss() }, onClose: { invites.dismiss() })
			}
		}
		// Only Maskin links go to the router; it flags anything else (GitHub, ...) as unopenable, so
		// outside links must fall through to the markdown view's own confirm-and-open path.
		.environment(
			\.markdownInternalLinkHandler,
			{ @MainActor [runtime] url in
				if DeepLink(url: url) != nil { return runtime.open(url) }
				// A page of the workspace the app has no screen for (the marketplace's own address, a
				// sub-page): say so, instead of sending the person to Safari and a login.
				if DeepLink.isWorkspacePage(url) {
					toast = L10n.tr("The app can't open this page yet.")
					return true
				}
				return false
			})
		.environment(\.markdownInternalLinkInfo, { @MainActor [links] url in links.info(for: url) })
		.environment(\.markdownStandaloneLink, { @MainActor [environment] url, _ in
			LinkedItemStores.standaloneStyle(for: url, environment: environment)
		})
		.environment(\.markdownChipPreview, { @MainActor [environment] url in
			LinkedItemStores.chipPreview(for: url, environment: environment)
		})
		.environment(\.canPlaceCalls, Self.canPlaceCalls)
		.environment(\.showToast, { @MainActor message in toast = message })
		.overlay(alignment: .bottom) { toastView }
		.environment(
			\.attachmentImages,
			AttachmentImages(
				cached: { [chatImages] id in chatImages.cachedImage(for: id) },
				load: { [chatImages] id in await chatImages.image(for: id) })
		)
		.environment(\.viewerName, auth.session?.name)
		.environment(\.attachmentDownloader, attachmentDownloader)
		.environment(\.openAttachment, { @MainActor [runtime] id in runtime.openFile(id) })
		.task { onRuntimeReady(runtime) }
		.task { ThreadWarmup.run() }
		.task(id: auth.session?.apiKey) { await environment.workspaces.refresh() }
		.task(id: auth.credentials) { environment.syncEvents() }
		.task(id: runtime.syncKey) { runtime.sync() }
		.task(id: auth.session?.actorId) { await runtime.actorChanged(auth.session?.actorId) }
		// The saved language overwrites the one kept on the phone, so web and iPhone agree.
		.task(id: auth.session?.actorId) {
			guard let actorId = auth.session?.actorId else { return }
			await LanguageSync(store: language, api: APIProfileLanguageSource(http: languageHTTP)).pull(actorId: actorId)
		}
		// The person changed the phone's language: only matters while the choice is Device.
		.onReceive(NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)) { _ in
			if let change = language.deviceLanguageChanged() {
				Analytics.shared.languageChanged(from: change.from, to: change.to, source: "device")
			}
		}
		.task { await runtime.updateBadge() }
		.onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { _ in
			runtime.timeZoneDidChange()
		}
		#if os(iOS)
			.onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
				chatImages.clearMemory()
			}
		#endif
		.onChange(of: [auth.session?.actorId ?? "", auth.session?.workspaceId ?? ""]) {
			widgetReloader.reload()
		}
		.onChange(of: scenePhase) { _, phase in
			if phase == .background { widgetReloader.reload() }
			switch phase {
			case .active: runtime.scenePhaseChanged(.active)
			case .inactive: runtime.scenePhaseChanged(.inactive)
			case .background: runtime.scenePhaseChanged(.background)
			@unknown default: break
			}
		}
	}
}

extension RootView {
	/// An iPhone can call; an iPad or Mac can when the system can open a `tel:` link (iPhone calling set up).
	fileprivate static var canPlaceCalls: Bool {
		#if os(iOS)
			guard let dial = URL(string: "tel:0") else { return false }
			return UIApplication.shared.canOpenURL(dial)
		#else
			return false
		#endif
	}

	/// A short glass pill ("Copied") over the bottom of the app, gone after two seconds. It never
	/// takes a tap, and sits one composer bar (a one-line box, 44pt) plus a gap above the bottom
	/// edge so it does not cover the chat message box.
	@ViewBuilder
	fileprivate var toastView: some View {
		if let toast {
			Text(toast)
				.maskinText(.subhead)
				.foregroundStyle(MaskinColor.ink)
				.padding(.horizontal, MaskinSpace.s9)
				.frame(minHeight: MaskinSpace.touchMin)
				.maskinGlass(in: Capsule())
				.padding(.bottom, MaskinSpace.s11 + MaskinSpace.touchMin + MaskinSpace.s9)
				.allowsHitTesting(false)
				.transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
				.accessibilityElement(children: .combine)
				.task(id: toast) {
					AccessibilityNotification.Announcement(toast).post()
					try? await Task.sleep(for: .seconds(2))
					if !Task.isCancelled { self.toast = nil }
				}
		}
	}

	fileprivate static func makeInvites(_ environment: AppEnvironment) -> InviteCoordinator {
		let remote = APIInviteRemote(
			baseURL: environment.baseURL, clientSource: environment.clientSource)
		return InviteCoordinator(pending: UserDefaultsPendingInviteStore()) { token in
			InviteStore(
				token: token, remote: remote,
				viewer: {
					environment.auth.session.map { InviteViewer(apiKey: $0.apiKey, email: $0.email) }
				},
				signedUp: { signUp in
					try environment.auth.adopt(
						StoredSession(
							apiKey: signUp.apiKey, actorId: signUp.actorId, name: signUp.name,
							email: signUp.email, workspaceId: signUp.workspaceId))
				},
				joined: { workspaceId in
					// Load the new workspace into the list first, then switch to it.
					await environment.workspaces.refresh()
					environment.auth.selectWorkspace(workspaceId)
				})
		}
	}

	@ViewBuilder
	fileprivate func firstUse(session: StoredSession, auth: AuthSession) -> some View {
		let workspaces = environment.workspaces
		FirstUseView(
			name: session.name,
			readiness: FirstUseReadiness.resolve(
				provisioningFailed: auth.workspaceProvisioningFailed,
				workspaceCount: workspaces.workspaces.count,
				isLoading: isRetryingWorkspace || workspaces.phase == .loading),
			hasWelcomeChat: welcomeChatId != nil,
			onOpenWelcome: {
				finishFirstUse(session: session)
				if let id = welcomeChatId, let ws = auth.session?.workspaceId {
					runtime.present(.chat(workspaceId: ws, id: id))
				}
			},
			onContinue: { finishFirstUse(session: session) },
			onRetry: {
				isRetryingWorkspace = true
				Task {
					await workspaces.refresh()
					isRetryingWorkspace = false
				}
			},
			// No notification step here: the system prompt waits for a moment of value, offered
			// by `NotificationPromptCoordinator` (see `AppRuntime.valueMomentSeen()`).
			onEnableNotifications: nil)
	}

	fileprivate func finishFirstUse(session: StoredSession) {
		environment.auth.firstUse.markSeen(actorId: session.actorId)
		firstUseActorId = nil
	}
}

#Preview("Signed out") { RootView(environment: .preview(signedIn: false)) }
#Preview("Signed in") { RootView(environment: .preview()) }
