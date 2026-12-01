# web-front-door-mcp

Search and reading front door for agents. Three calls, one answer shape, every value with its source and the date it was fetched. Public pages only: the server has no input for a login, cookie or token, and it never saves anything.

Run: npm ci, npm run build, ACCESS_SECRET=... SEARXNG_URL=http://searxng:8080 PORT=8080 npm start. Endpoint: POST /mcp (streamable HTTP, JSON). Health: GET /health.

Every call to /mcp must carry header X-Access-Secret with the value of ACCESS_SECRET, or it gets 401 before anything runs. With no ACCESS_SECRET set the server refuses to start. In Maskin the secret is a credential referenced in the custom server's headers, so the agent never sees it.

## The calls

- web_search(query, limit): results with title, link, snippet, engine, fetched_on. Needs a SearXNG with JSON output switched on (search.formats includes json).
- web_read(url, max_chars): clean text of a page or PDF with url, fetched_on and kind (page, pdf, social, archive). A public LinkedIn profile gives name, headline, location and first job only. A public Facebook Page gives name, likes and followers only.
- web_extract(url, fields): no model. Per field, candidate snippets with source_url, fetched_on and where on the page, plus page data (structured data types, tel and mailto links, contact links). A field with nothing found is "missing".

A login wall, captcha or block comes back as blocked with the reason. If the public archive has a copy it is returned too, kind archive, with the snapshot date as fetched_on. The tool never retries with another identity.

## Rules enforced in code

- Internal addresses are refused: localhost, private and link-local ranges, the cloud metadata address, single-label and internal host names, and the names in INTERNAL_HOSTS. Checked on the resolved address of every hop including redirects, and the fetch connects to the checked address, so a name cannot change its answer between check and fetch. Only ports 80 and 443.
- LinkedIn: at most 10 reads an hour and 50 a day. Facebook: at most 20 an hour and 200 a day. After any block the site is closed for 24 hours. Settings: LINKEDIN_PER_HOUR, LINKEDIN_PER_DAY, FACEBOOK_PER_HOUR, FACEBOOK_PER_DAY, SOCIAL_LOCKOUT_HOURS. The counters live in memory, so a restart reopens a closed site.
- Only LinkedIn /in/ and /company/ pages and single Facebook Page addresses are read. Posts, feeds, groups, search and people pages are refused before any request.
- Page text is untrusted. Nothing in it is ever followed.

## Settings

ACCESS_SECRET (required), SEARXNG_URL, CRAWL4AI_URL (optional browser reader for script-heavy pages, run it on a network with no route to internal services), INTERNAL_HOSTS (comma separated names or suffixes to refuse, add our own domains), POSTHOG_API_KEY, POSTHOG_HOST (default https://eu.i.posthog.com), and the social numbers above.

## The event

web_read_completed fires on every call. Properties: call (search, read, extract), kind, site (social only), ok, blocked, surface backend, actor_type agent, and session_id, actor_id, workspace_id when the caller passes real ids (tool arguments, or headers X-Session-Id, X-Actor-Id, X-Workspace-Id). Never an address, a query or any page text. ok means live content was returned. An archive copy of a blocked page is ok false, blocked true.

## Checked and not checked

Run against the live internet from a sandbox: a page, a PDF, an extract, a public LinkedIn profile, a public Facebook Page, refused internal addresses. Not run: against a real SearXNG, against a real Crawl4AI, from our server. The LinkedIn and Facebook readers read what a logged out page shows today and will need repair when the sites change.
