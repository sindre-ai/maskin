# Deep research (web-front-door-mcp)

Deep research for agents: search and reading. Three calls, one answer shape, every value with its source and the date it was fetched. Public pages only: the server has no input for a login, cookie or token, and it never saves anything. The folder, package and app keep the old name web-front-door-mcp, so the build path does not change.

Run: npm ci, npm run build, ACCESS_SECRET=... SEARXNG_URL=(optional, see below) PORT=8080 npm start. Endpoint: POST /mcp (streamable HTTP, JSON). Health: GET /health.

Every call to /mcp must carry header X-Access-Secret with the value of ACCESS_SECRET, or it gets 401 before anything runs. With no ACCESS_SECRET set the server refuses to start. In Maskin the secret is a credential referenced in the custom server's headers, so the agent never sees it.

## The calls

- web_search(query, limit, time_range, sites): results with title, link, snippet, engine, fetched_on. Optional time_range (day, week, month, year) is passed to SearXNG as time_range; engines that cannot filter by date ignore it, so results carry published_on when an engine gives one. Optional sites (1 to 10 plain domain names) becomes a site: filter in the query, and results from other hosts are dropped. Without them the request and the answer are unchanged. Needs a SearXNG with JSON output switched on (search.formats includes json). While SEARXNG_URL is empty (no search server yet), the call fails at once with "Search is not available yet" and nothing is requested; web_read and web_extract work without it.
- web_read(url, max_chars, query): clean text of a page or PDF with url, fetched_on, kind (page, pdf, social, archive) and reader (plain, or browser when the browser reader produced the text; also on web_extract). With query, the answer holds the best matching passages instead of the text: up to 5, best first, each with text, start and end (character positions in the page text) and score, plus text_length. Plain text ranking (BM25 over passages of about 700 characters), no model. Nothing matching gives an empty excerpts list and a note saying so. max_chars does not apply with a query. A blank query is the same as none. LinkedIn and Facebook reads ignore it. A public LinkedIn profile gives name, headline, location and first job only. A public Facebook Page gives name, likes and followers only.
- web_extract(url, fields, schema): no model. Give fields, a schema or both.
  - fields: per field, candidate snippets with source_url, fetched_on and where on the page, plus page data (structured data types, tel and mailto links, contact links). A field written as a phrase ("price per plan", "AI credits", "plan names") that is not on the page word for word is matched on its content words, and a pricing page gives one candidate per plan (name, price, unit). That fallback only runs for a field that found nothing otherwise. A field with nothing found is "missing".
  - schema: a page template, a CSS schema in the shape Crawl4AI uses (baseSelector, optional baseFields, fields with name, selector and type text, attribute, html, nested, list or nested_list). The agent writes it once from one sample page and runs it over every page of that kind. It returns schema_result with one record per match, each with source_url and fetched_on, and lists the fields that came back empty in every record. It is checked before any page is fetched (sizes capped, unknown keys refused, bad selectors named). Plain CSS only, no XPath. Not allowed on LinkedIn and Facebook. If it matches nothing and the browser reader is set, it is tried once on the rendered page.

A login wall, captcha or block comes back as blocked with the reason. If the public archive has a copy it is returned too, kind archive, with the snapshot date as fetched_on. The tool never retries with another identity.

## Rules enforced in code

- Internal addresses are refused: localhost, private and link-local ranges, the cloud metadata address, single-label and internal host names, and the names in INTERNAL_HOSTS. Checked on the resolved address of every hop including redirects, and the fetch connects to the checked address, so a name cannot change its answer between check and fetch. Only ports 80 and 443.
- LinkedIn: at most 10 reads an hour and 50 a day. Facebook: at most 20 an hour and 200 a day. After any block the site is closed for 24 hours. Settings: LINKEDIN_PER_HOUR, LINKEDIN_PER_DAY, FACEBOOK_PER_HOUR, FACEBOOK_PER_DAY, SOCIAL_LOCKOUT_HOURS. The counters live in memory, so a restart reopens a closed site.
- robots.txt is respected on ordinary sites: it is read once an hour per site, a page it disallows comes back blocked with the reason (no archive copy is offered), a missing file allows, a server error blocks, and a redirect to another site is checked against that site. LinkedIn and Facebook follow their own rules above.
- Only LinkedIn /in/ and /company/ pages and single Facebook Page addresses are read. Posts, feeds, groups, search and people pages are refused before any request.
- Page text is untrusted. Nothing in it is ever followed.

## Settings

ACCESS_SECRET (required), SEARXNG_URL, CRAWL4AI_URL (optional browser reader for script-heavy pages, run it on a network with no route to internal services), CRAWL4AI_TOKEN (its bearer token, if the reader asks for one), INTERNAL_HOSTS (comma separated names or suffixes to refuse, add our own domains), POSTHOG_API_KEY, POSTHOG_HOST (default https://eu.i.posthog.com), and the social numbers above.

## The browser reader (Crawl4AI)

Used for script-heavy pages, and only when CRAWL4AI_URL is set. Each call is POST /crawl with a fixed body (see crawl4ai.ts): cache bypass and check_robots_txt on, nothing else, and no browser or proxy settings. Stealth mode and proxy rotation are never asked for, and the Crawl4AI server refuses proxy settings in a request, so they stay off only if the server's own browser settings keep them off (the server task must not enable them). The browser follows redirects on its own, so every address it reports reaching is checked again and the whole answer is dropped if any is internal. The server also needs its own network rule that blocks private ranges, localhost and the cloud metadata address.

## The event

web_read_completed fires on every call. Properties: call (search, read, extract), kind, site (social only), reader (plain or browser, on reads and extracts that loaded a page), ok, blocked, reason (only when blocked or failed, see below), surface backend, actor_type agent, and session_id, actor_id, workspace_id when the caller passes real ids (tool arguments, or headers X-Session-Id, X-Actor-Id, X-Workspace-Id). Never an address, a query or any page text. ok means live content was returned.

reason is one word from a fixed list (see reasons.ts), set when blocked is true or the call failed: robots, login_wall, captcha, rate_limit, site_cap (our own LinkedIn and Facebook caps), timeout, refused (internal or out-of-scope address), engine_error (every search engine failed for another reason), http_error, too_large, backend_down, not_available, other. For a blocked search it is picked from what the search server says about each engine (captcha, then rate_limit, then timeout, else engine_error). It is chosen from our own text, which is never sent. A call with ok false and blocked false is a failure; its reason says which kind.

Reading the numbers: blocked search means no results and at least one engine did not answer, so it counts a throttled engine even when the others honestly found nothing. Break down by reason before drawing a conclusion. An archive copy of a blocked page is ok false, blocked true.

## Checked and not checked

Run against the live internet from a sandbox: a page, a PDF, an extract, a public LinkedIn profile, a public Facebook Page, refused internal addresses. Not run: against a real SearXNG, against a real Crawl4AI, from our server. The LinkedIn and Facebook readers read what a logged out page shows today and will need repair when the sites change.
