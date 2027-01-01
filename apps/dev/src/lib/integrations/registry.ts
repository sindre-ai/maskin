import type { ResolvedProvider } from './types'

import { config as ahrefsConfig } from './providers/ahrefs/config'
import { config as airtableConfig } from './providers/airtable/config'
import { config as amplitudeConfig } from './providers/amplitude/config'
import { config as apifyConfig } from './providers/apify/config'
import { config as apolloConfig } from './providers/apollo/config'
import { config as asanaConfig } from './providers/asana/config'
import { config as atlassianConfig } from './providers/atlassian/config'
import { config as attioConfig } from './providers/attio/config'
import {
	config as azureDevopsConfig,
	parseTokenResponse as azureDevopsParseTokenResponse,
} from './providers/azure-devops/config'
import { config as boxConfig } from './providers/box/config'
import { config as brevoConfig } from './providers/brevo/config'
import { config as brexConfig } from './providers/brex/config'
import {
	config as businessCentralConfig,
	parseTokenResponse as businessCentralParseTokenResponse,
} from './providers/business-central/config'
import { config as calendlyConfig } from './providers/calendly/config'
import { config as canvaConfig } from './providers/canva/config'
import { config as clayConfig } from './providers/clay/config'
import { config as clickupConfig } from './providers/clickup/config'
import { config as cloudflareConfig } from './providers/cloudflare/config'
import { config as codaConfig } from './providers/coda/config'
import { config as context7Config } from './providers/context7/config'
import { config as customMcpConfig } from './providers/custom-mcp/config'
import { config as datadogConfig } from './providers/datadog/config'
import { config as deelConfig } from './providers/deel/config'
import { deepdotsAuth } from './providers/deepdots/auth'
import { config as deepdotsConfig } from './providers/deepdots/config'
import { config as dineroConfig } from './providers/dinero/config'
import { config as docusignConfig } from './providers/docusign/config'
import { config as drataConfig } from './providers/drata/config'
import { config as dropboxConfig } from './providers/dropbox/config'
// Import provider configs
import { config as fathomConfig } from './providers/fathom/config'
import { config as figmaConfig } from './providers/figma/config'
import { config as firecrawlConfig } from './providers/firecrawl/config'
import { config as firefliesConfig } from './providers/fireflies/config'
import { config as framerConfig } from './providers/framer/config'
import { config as freshbooksConfig } from './providers/freshbooks/config'
import { githubAuth } from './providers/github/auth'
import { config as githubConfig } from './providers/github/config'
import { githubEventNormalizer } from './providers/github/webhooks'
import { config as gmailConfig } from './providers/gmail/config'
import { resolveExternalId as gmailResolveExternalId } from './providers/gmail/resolve-id'
import { fanOutGmailHistory, setupGmailWatch, stopGmailWatch } from './providers/gmail/watch'
import { gmailEventNormalizer, gmailWebhookVerifier } from './providers/gmail/webhooks'
import { config as gongConfig } from './providers/gong/config'
import { config as googleCalendarConfig } from './providers/google-calendar/config'
import { resolveExternalId as googleCalendarResolveExternalId } from './providers/google-calendar/resolve-id'
import { config as googleDriveConfig } from './providers/google-drive/config'
import { setupDriveInstall } from './providers/google-drive/install'
import { resolveExternalId as googleDriveResolveExternalId } from './providers/google-drive/resolve-id'
import { stopDriveChannel } from './providers/google-drive/watch'
import { driveWebhookVerifier } from './providers/google-drive/webhooks'
import { config as googleMeetConfig } from './providers/google-meet/config'
import { resolveExternalId as googleMeetResolveExternalId } from './providers/google-meet/resolve-id'
import { fanOutMeetEvent, setupMeetWatch, stopMeetWatch } from './providers/google-meet/watch'
import {
	extractMeetDeliveryId,
	meetEventNormalizer,
	meetWebhookVerifier,
	resolveMeetInstallationId,
} from './providers/google-meet/webhooks'
import { config as googleSearchConsoleConfig } from './providers/google-search-console/config'
import { startGscBackfill } from './providers/google-search-console/sync'
import { config as granolaConfig } from './providers/granola/config'
import { config as greenhouseConfig } from './providers/greenhouse/config'
import { config as gustoConfig } from './providers/gusto/config'
import { config as hexConfig } from './providers/hex/config'
import { config as hubspotConfig } from './providers/hubspot/config'
import { config as icloudConfig } from './providers/icloud/config'
import { config as intercomConfig } from './providers/intercom/config'
import { config as klaviyoConfig } from './providers/klaviyo/config'
import { config as latticeConfig } from './providers/lattice/config'
import {
	config as linearConfig,
	resolveExternalId as linearResolveExternalId,
} from './providers/linear/config'
import { linearEventNormalizer } from './providers/linear/webhooks'
import { config as linkedinConfig } from './providers/linkedin-unipile/config'
import { deleteUnipileAccountOnDisconnect } from './providers/linkedin-unipile/disconnect'
import { config as lookerConfig } from './providers/looker/config'
import { config as mailchimpConfig } from './providers/mailchimp/config'
import { config as makeConfig } from './providers/make/config'
import { config as mercuryConfig } from './providers/mercury/config'
import {
	config as microsoftConfig,
	parseTokenResponse as microsoftParseTokenResponse,
} from './providers/microsoft/config'
import { resolveExternalId as microsoftResolveExternalId } from './providers/microsoft/resolve-id'
import { setupMicrosoftInstall } from './providers/microsoft/sync'
import { config as miroConfig } from './providers/miro/config'
import { config as mixpanelConfig } from './providers/mixpanel/config'
import { config as mondayConfig } from './providers/monday/config'
import { config as muralConfig } from './providers/mural/config'
import { config as neonConfig } from './providers/neon/config'
import { config as netlifyConfig } from './providers/netlify/config'
import { config as newRelicConfig } from './providers/new-relic/config'
import { config as notionConfig } from './providers/notion/config'
import { config as numinaConfig } from './providers/numina/config'
import { config as otterConfig } from './providers/otter/config'
import { config as outreachConfig } from './providers/outreach/config'
import { config as pagerdutyConfig } from './providers/pagerduty/config'
import { config as pipedriveConfig } from './providers/pipedrive/config'
import { config as planetscaleConfig } from './providers/planetscale/config'
import { config as posthogConfig } from './providers/posthog/config'
import { config as powerBiConfig } from './providers/power-bi/config'
import { config as rampConfig } from './providers/ramp/config'
import { config as resendConfig } from './providers/resend/config'
import { config as retoolConfig } from './providers/retool/config'
import { config as salesforceConfig } from './providers/salesforce/config'
import { config as semrushConfig } from './providers/semrush/config'
import { config as sentryConfig } from './providers/sentry/config'
import { config as skjaldConfig } from './providers/skjald/config'
import { reapSlackUserLinks } from './providers/slack/account-link'
import {
	config as slackConfig,
	slackExtractDeliveryId,
	parseTokenResponse as slackParseTokenResponse,
	resolveExternalId as slackResolveExternalId,
	slackWebhookPreHandler,
} from './providers/slack/config'
import {
	removeSlackDefaultTriggers,
	seedSlackDefaultTriggers,
} from './providers/slack/default-triggers'
import { slackWebhookFanOut } from './providers/slack/fan-out'
import { probeSlackTierOnInstall } from './providers/slack/tier-cache'
import { slackEventNormalizer } from './providers/slack/webhooks'
import { config as squarespaceConfig } from './providers/squarespace/config'
import { config as stripeConfig } from './providers/stripe/config'
import { config as supabaseConfig } from './providers/supabase/config'
import { config as tavilyConfig } from './providers/tavily/config'
import { config as trelloConfig } from './providers/trello/config'
import { ubersuggestAuth } from './providers/ubersuggest/auth'
import { config as ubersuggestConfig } from './providers/ubersuggest/config'
import { config as unicontaConfig } from './providers/uniconta/config'
import { config as vantaConfig } from './providers/vanta/config'
import { config as vercelConfig } from './providers/vercel/config'
import { config as webflowConfig } from './providers/webflow/config'
import { config as wixConfig } from './providers/wix/config'
import { config as woocommerceConfig } from './providers/woocommerce/config'
import { config as wordpressSelfHostedConfig } from './providers/wordpress-self-hosted/config'
import { config as wordpressConfig } from './providers/wordpress/config'
import { config as xeroConfig } from './providers/xero/config'
import { config as youtubeConfig } from './providers/youtube/config'
import { revokeYoutubeGrant } from './providers/youtube/disconnect'
import { resolveExternalId as youtubeResolveExternalId } from './providers/youtube/resolve-id'
import { config as zapierConfig } from './providers/zapier/config'
import { config as zendeskConfig } from './providers/zendesk/config'
import { config as zoomConfig } from './providers/zoom/config'
import { config as zoominfoConfig } from './providers/zoominfo/config'

const providers = new Map<string, ResolvedProvider>()

// ── Register providers ─────────────────────────────────────────────────────

providers.set('github', {
	config: githubConfig,
	customAuth: githubAuth,
	customNormalizer: githubEventNormalizer,
})

providers.set('linear', {
	config: linearConfig,
	customNormalizer: linearEventNormalizer,
	resolveExternalId: linearResolveExternalId,
})

providers.set('slack', {
	config: slackConfig,
	parseTokenResponse: slackParseTokenResponse,
	resolveExternalId: slackResolveExternalId,
	customNormalizer: slackEventNormalizer,
	webhookPreHandler: slackWebhookPreHandler,
	extractDeliveryId: slackExtractDeliveryId,
	webhookFanOut: slackWebhookFanOut,
	// Seed the tier cache, then the default @mention / DM responder triggers —
	// without them, mention events sit unconsumed and the bot never answers.
	// Both are fail-soft internally.
	postInstall: async (ctx) => {
		await probeSlackTierOnInstall(ctx)
		await seedSlackDefaultTriggers(ctx)
	},
	// On disconnect, reap slack_user_links rows for this team/workspace pair so
	// the next mention re-prompts (AC-T5), and remove the seeded default
	// triggers (kept if another Slack team is still connected). Best-effort —
	// never blocks the disconnect even if the table read fails.
	preDisconnect: async (ctx) => {
		await reapSlackUserLinks(ctx)
		await removeSlackDefaultTriggers(ctx)
	},
	// File downloads can blow past Slack's 3s ack budget; process them off the
	// hot path. The delivery claim still happens sync so retries are deduped.
	asyncProcessing: true,
})

providers.set('gmail', {
	config: gmailConfig,
	customWebhookVerifier: gmailWebhookVerifier,
	customNormalizer: gmailEventNormalizer,
	resolveExternalId: gmailResolveExternalId,
	postInstall: setupGmailWatch,
	webhookFanOut: fanOutGmailHistory,
	preDisconnect: stopGmailWatch,
})

providers.set('google-calendar', {
	config: googleCalendarConfig,
	resolveExternalId: googleCalendarResolveExternalId,
})

// google-drive — provider registration + connect/revoke path. Workspace-scoped
// like Gmail / GCal / Meet (deliberately NOT in `actorScopedProviders`).
// `postInstall` stores config.drive.peopleId and opens the changes.watch channel;
// `preDisconnect` only stops the channel. It does not revoke the Google grant: that
// grant is shared with other workspaces and Google providers (same as Calendar).
// Deliveries do not go through the '/:provider' catch-all: webhookApp has a dedicated
// POST /google-drive route (token check, channel-id join, dedup, fan-out in
// google-drive/webhook-handler.ts), so no pre-handler or fan-out hook is set here.
// The verifier below only keeps the catch-all closed if that route is ever removed.
providers.set('google-drive', {
	config: googleDriveConfig,
	customWebhookVerifier: driveWebhookVerifier,
	resolveExternalId: googleDriveResolveExternalId,
	postInstall: setupDriveInstall,
	preDisconnect: stopDriveChannel,
})

// google-meet — provider registration + Task 3 (read-path / async ingest) webhook
// wiring. Wiring the provider:
//  - lets `google-meet` appear in `GET /api/integrations/providers`,
//  - exercises the generic OAuth machinery + `INTEGRATION_ENCRYPTION_KEY`
//    decrypt path against a new Google provider (bet smokes S1 + S3),
//  - lets the callback route persist `config.meet.peopleId` (S12 smoke),
//  - keeps the row workspace-scoped like Gmail / GCal — Meet is deliberately
//    NOT added to `actorScopedProviders` in `lib/integrations/lookup.ts`.
// `postInstall` opens the Workspace Events subscription; the verifier +
// normalizer + fan-out map Pub/Sub push deliveries to integration rows.
providers.set('google-meet', {
	config: googleMeetConfig,
	customWebhookVerifier: meetWebhookVerifier,
	customNormalizer: meetEventNormalizer,
	resolveExternalId: googleMeetResolveExternalId,
	resolveInstallationId: resolveMeetInstallationId,
	extractDeliveryId: extractMeetDeliveryId,
	postInstall: setupMeetWatch,
	webhookFanOut: fanOutMeetEvent,
	preDisconnect: stopMeetWatch,
})

// google-search-console — `postInstall` starts the detached 16-month backfill; the
// daily delta sync runs from services/gsc-sync-scheduler.ts.
providers.set('google-search-console', {
	config: googleSearchConsoleConfig,
	postInstall: startGscBackfill,
})

// microsoft — Teams transcripts. Workspace-scoped like Google Meet. No webhook: the poll job in
// services/microsoft-sync-scheduler.ts lands the transcripts. `postInstall` puts the standing
// help line on the Settings tile.
providers.set('microsoft', {
	config: microsoftConfig,
	parseTokenResponse: microsoftParseTokenResponse,
	resolveExternalId: microsoftResolveExternalId,
	postInstall: setupMicrosoftInstall,
})

providers.set('posthog', {
	config: posthogConfig,
})

providers.set('miro', {
	config: miroConfig,
})

providers.set('mixpanel', {
	config: mixpanelConfig,
})

providers.set('vercel', {
	config: vercelConfig,
})

providers.set('canva', {
	config: canvaConfig,
})

providers.set('webflow', {
	config: webflowConfig,
})

providers.set('notion', {
	config: notionConfig,
})

providers.set('numina', {
	config: numinaConfig,
})

providers.set('airtable', {
	config: airtableConfig,
})

providers.set('atlassian', {
	config: atlassianConfig,
})

providers.set('azure-devops', {
	config: azureDevopsConfig,
	parseTokenResponse: azureDevopsParseTokenResponse,
})

providers.set('amplitude', {
	config: amplitudeConfig,
})

providers.set('attio', {
	config: attioConfig,
})

providers.set('clickup', {
	config: clickupConfig,
})

providers.set('sentry', {
	config: sentryConfig,
})

providers.set('zapier', {
	config: zapierConfig,
})

// youtube — read-only, own channel. Workspace-scoped like Meet (deliberately NOT in
// `actorScopedProviders`). No webhook, postInstall or watch hooks: reads are on demand.
// `preDisconnect` revokes the Google grant and purges cached reads and session logs.
providers.set('youtube', {
	config: youtubeConfig,
	resolveExternalId: youtubeResolveExternalId,
	preDisconnect: revokeYoutubeGrant,
})

providers.set('zoom', {
	config: zoomConfig,
})

// wordpress-self-hosted — connects from a site address, username and application password form
// (routes/integrations-wordpress-self-hosted.ts), mounted before the generic /api/integrations routes.
providers.set('wordpress-self-hosted', {
	config: wordpressSelfHostedConfig,
})

// icloud — connects from an Apple ID and app-specific password form (routes/integrations-icloud.ts),
// mounted before the generic /api/integrations routes.
providers.set('icloud', {
	config: icloudConfig,
})

providers.set('salesforce', {
	config: salesforceConfig,
})

providers.set('box', {
	config: boxConfig,
})

providers.set('lattice', {
	config: latticeConfig,
})

providers.set('looker', {
	config: lookerConfig,
})

providers.set('power-bi', {
	config: powerBiConfig,
})

providers.set('woocommerce', {
	config: woocommerceConfig,
})

providers.set('zendesk', {
	config: zendeskConfig,
})

providers.set('fireflies', {
	config: firefliesConfig,
})

providers.set('granola', {
	config: granolaConfig,
})

providers.set('fathom', {
	config: fathomConfig,
})

providers.set('otter', {
	config: otterConfig,
})

providers.set('cloudflare', {
	config: cloudflareConfig,
})

providers.set('supabase', {
	config: supabaseConfig,
})

providers.set('neon', {
	config: neonConfig,
})

providers.set('planetscale', {
	config: planetscaleConfig,
})

providers.set('netlify', {
	config: netlifyConfig,
})

providers.set('datadog', {
	config: datadogConfig,
})

providers.set('new-relic', {
	config: newRelicConfig,
})

providers.set('pagerduty', {
	config: pagerdutyConfig,
})

providers.set('retool', {
	config: retoolConfig,
})

providers.set('hex', {
	config: hexConfig,
})

providers.set('apollo', {
	config: apolloConfig,
})

providers.set('zoominfo', {
	config: zoominfoConfig,
})

providers.set('outreach', {
	config: outreachConfig,
})

providers.set('gong', {
	config: gongConfig,
})

providers.set('clay', {
	config: clayConfig,
})

providers.set('calendly', {
	config: calendlyConfig,
})

providers.set('monday', {
	config: mondayConfig,
})

providers.set('make', {
	config: makeConfig,
})

providers.set('uniconta', {
	config: unicontaConfig,
})

providers.set('business-central', {
	config: businessCentralConfig,
	parseTokenResponse: businessCentralParseTokenResponse,
})

providers.set('dinero', {
	config: dineroConfig,
})

providers.set('hubspot', {
	config: hubspotConfig,
})

providers.set('asana', {
	config: asanaConfig,
})

providers.set('docusign', {
	config: docusignConfig,
})

providers.set('figma', {
	config: figmaConfig,
})

providers.set('dropbox', {
	config: dropboxConfig,
})

providers.set('intercom', {
	config: intercomConfig,
})

providers.set('pipedrive', {
	config: pipedriveConfig,
})

providers.set('ramp', {
	config: rampConfig,
})

providers.set('squarespace', {
	config: squarespaceConfig,
})

providers.set('xero', {
	config: xeroConfig,
})

providers.set('stripe', {
	config: stripeConfig,
})

// resend — bring-your-own integration for customer-domain email send+receive
// (bet cf2bcc85). Deliberately no `extractDeliveryId` / `customWebhookVerifier`
// / `customNormalizer` / `webhookFanOut` / `postInstall` / `preDisconnect` on
// this entry — Resend deliveries land on a dedicated `webhookApp.post(
// '/resend/:token', ...)` route (Task 3) that reads the per-row Svix secret
// inline and dedupes on `data.email_id` from the payload. If anyone later
// tries to route Resend through the `/:provider` catch-all, they will silently
// lose dedup because there's no `extractDeliveryId` here — the config comment
// spells the same warning out at the source of truth (spec §12.3).
providers.set('resend', {
	config: resendConfig,
})

providers.set('custom-mcp', {
	config: customMcpConfig,
})

providers.set('skjald', {
	config: skjaldConfig,
})

providers.set('ubersuggest', {
	config: ubersuggestConfig,
	customAuth: ubersuggestAuth,
})

// deepdots — connects from an email and password form (routes/integrations-deepdots.ts),
// which is mounted before the generic /api/integrations routes. The generic connect
// route would try to build an OAuth redirect and fail, so it must not run for it.
providers.set('deepdots', {
	config: deepdotsConfig,
	customAuth: deepdotsAuth,
})

// linkedin-unipile — the connect + callback flow is LinkedIn's Hosted Auth
// Wizard, not OAuth2. The provider is registered here (so it appears in
// GET /api/integrations/providers alongside the others) but the connect
// route lives at apps/dev/src/routes/integrations-linkedin-unipile.ts and
// is mounted BEFORE the generic /api/integrations route in app-factory.ts
// so the specific prefix wins the trie. The generic connect handler must
// NOT run for this provider — it would try to build an OAuth2 authorization
// URL and fail.
providers.set('linkedin-unipile', {
	config: linkedinConfig,
	// P3-B: symmetric disconnect. On disconnect, ask Unipile to delete the
	// upstream account (best-effort; 404/5xx never block the local disconnect).
	// Closes the recurring-cost leak from insight (3) "Unipile pile-up on
	// disconnect". Same helper is exported for P3-H (reconnect-orphan cleanup).
	preDisconnect: deleteUnipileAccountOnDisconnect,
})
providers.set('klaviyo', {
	config: klaviyoConfig,
})

providers.set('mailchimp', {
	config: mailchimpConfig,
})

providers.set('brevo', {
	config: brevoConfig,
})

providers.set('mercury', {
	config: mercuryConfig,
})

providers.set('brex', {
	config: brexConfig,
})

providers.set('gusto', {
	config: gustoConfig,
})

providers.set('deel', {
	config: deelConfig,
})

providers.set('greenhouse', {
	config: greenhouseConfig,
})

providers.set('vanta', {
	config: vantaConfig,
})

providers.set('drata', {
	config: drataConfig,
})

providers.set('trello', {
	config: trelloConfig,
})

providers.set('mural', {
	config: muralConfig,
})

providers.set('framer', {
	config: framerConfig,
})

providers.set('wix', {
	config: wixConfig,
})

providers.set('coda', {
	config: codaConfig,
})

providers.set('freshbooks', {
	config: freshbooksConfig,
})

// wordpress (WordPress.com) — hosted MCP server, signs in through the app Maskin owns at WordPress.com.
providers.set('wordpress', {
	config: wordpressConfig,
})

// SEO and web data tools — hosted MCP servers, signed in through a client registered once per vendor.
providers.set('semrush', {
	config: semrushConfig,
})

providers.set('ahrefs', {
	config: ahrefsConfig,
})

providers.set('tavily', {
	config: tavilyConfig,
})

providers.set('firecrawl', {
	config: firecrawlConfig,
})

providers.set('apify', {
	config: apifyConfig,
})

providers.set('context7', {
	config: context7Config,
})

// ── Public API ─────────────────────────────────────────────────────────────

export function getProvider(name: string): ResolvedProvider {
	const provider = providers.get(name)
	if (!provider) {
		throw new Error(`Unknown integration provider: ${name}`)
	}
	return provider
}

export function listProviders(): ResolvedProvider[] {
	return Array.from(providers.values())
}
