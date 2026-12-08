// Canonical source-item IDs and metadata for the Product Analytics marketplace
// loop (slug kept from its first name, Product Usage). The one actor is the Product Analyst.
// Trigger and skill IDs are not listed as constants: they are derived per actor via `triggerIdsForActor` /
// `skillIdsForActor` in apps/dev/src/lib/marketplace-loops/loop-data.

export const PRODUCT_USAGE_ACTOR_ANALYST = 'beaa6cc3-8c50-424c-a129-4d529dee4e15'

export const PRODUCT_USAGE_LOOP_SLUG = 'product-usage-loop'
export const PRODUCT_USAGE_LOOP_NAME = 'Product Analytics'
// 1.1.0: renamed from Product Usage, adds the daily anomaly check, the Setup section and the Lifecycle tab.
// 1.2.0: generic version: new description and Setup template, case reads and feature verdicts, Dashboard
// and Health tabs replace Results and Lifecycle, three targets without numbers, an install checklist.
// 1.2.1: the marketplace description is one sentence; the long text moved to the flow body (PRODUCT_USAGE_LOOP_BODY).
export const PRODUCT_USAGE_LOOP_VERSION = '1.2.1'
export const PRODUCT_USAGE_LOOP_USE_CASE = 'Discovery'
// Earlier names of this flow. An install still carrying one is renamed by the version update.
export const PRODUCT_USAGE_LOOP_FORMER_NAMES: readonly string[] = ['Product Usage']

// The Setup section of the flow description. The agents read it first and never change it; the
// installer fills the empty lines. It starts at the marker the version update looks for.
export const PRODUCT_USAGE_SETUP_MARKER = '**Setup'
export const PRODUCT_USAGE_SETUP_SECTION = [
	'**Setup (everything specific to one workspace lives here; the flow, the agent and the triggers are generic and read this section first; edit it to fit your product, tools and people; the agents never change it)**',
	'',
	'Product and data',
	'- Product and platforms:',
	'- Analytics tool and project:',
	'- Tracking plan (what each event means and which areas exist):',
	'- Real people only (how to leave out internal and test users, and your own workspace):',
	'- Healthy feed (default: human events on every day of the last 7 days and no gap over 24 hours):',
	'- Known data gaps:',
	'- Activation / first value (default: sign-up, then the first meaningful action, then a second person invited):',
	'- Critical means (default: a success event in the plan falls by more than half week on week with a count of 10 or more behind it, or a main path stops producing events):',
	'',
	'Roles',
	'- Decisions and critical notices go to:',
	'- Owner of tracking fixes (events, dashboards, access):',
	'- Design counterpart (screen and flow friction goes to):',
	'- Deck builder for the weekly briefing:',
	'- Sets the flow targets at install:',
	'- Bets the analyst may move to succeeded or failed on analytics data (yes or no, and which):',
	'- Other usage sources to keep consistent with:',
	'- Customer and meeting evidence sources to count beside usage:',
	'',
	'If a line here is empty, the agents discover it from the analytics tool, mark the assumption as ASSUMED in one line on this flow, and carry on.',
].join('\n')

const PRODUCT_USAGE_LOOP_SUMMARY =
	'Reads how real people use your product, spots meaningful changes, trends, anomalies and friction, and files insights with a recommended action. Every Monday a Product Analyst reads the last seven days of real human usage from the analytics tool you connect, checks the feed is healthy first, reads each new outside workspace as a case, gives each feature a verdict (keep, fix first, improve discovery, question it), and files one sourced insight per finding with the count behind every number. It judges live bets on the data if you allow it. A daily check compares yesterday with the usual level. Two view tabs, Dashboard and Health, and a weekly HTML briefing deck replace a typical analytics dashboard and report. A critical finding notifies the person you name in Setup. A quiet week stays silent. Target numbers are set at install by the person you name in Setup, together with the workspace coordinator if the workspace has one; the analyst never invents one. Needs a product analytics tool such as PostHog, Mixpanel or Amplitude, connected after install. With none connected it says so once and stops.'

export const PRODUCT_USAGE_LOOP_BODY = `${PRODUCT_USAGE_LOOP_SUMMARY}\n\n${PRODUCT_USAGE_SETUP_SECTION}`
