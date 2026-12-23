# virk-cvr-mcp

Company register tool server for the Prospector. Two calls over the Virk CVR system-to-system feed (Elasticsearch over HTTP, user id and password). It stores nothing and sends nothing. Same pattern as billy-mcp: one more small app, one more secret. It is not part of the web front door, because the register needs a login and the front door promises none.

Run: npm ci, npm run build, ACCESS_SECRET=... CVR_USERNAME=... CVR_PASSWORD=... PORT=8080 npm start. Endpoint: POST /mcp (streamable HTTP, JSON). Health: GET /health.

Every call to /mcp must carry header X-Access-Secret with the value of ACCESS_SECRET, or it gets 401 before anything runs. With no ACCESS_SECRET set the server refuses to start. In Maskin the secret is a credential referenced in the custom server's headers. The register login (CVR_USERNAME, CVR_PASSWORD) lives only in this server's settings and is never returned to a caller.

## The calls

- find_companies: filters industry_code (2 to 6 digits, a shorter code matches the group), employee_band (10-19, 20-49, 50-99, 100-199, 200-499 and the others the register uses), postcodes or postcode_from and postcode_to, legal_form (aps, as, sole_proprietor or the register's numeric code), status (the register's own word such as NORMAL, Aktiv, Ophørt or OPLØSTEFTERFUSION, case and spaces ignored; left out or active means active firms only, NORMAL and Aktiv), min_age_years and max_age_years, name. Pages of up to 50 with a total. Firms with the advertising protection flag are left out unless exclude_advertising_protected is false.
- get_company: by cvr (8 digits) or domain, exactly one. Returns the same fields plus two lists. owners: name, kind (person or company), role, role_plain, since, ownership_percent. management: the same without a share (board members, directors, the auditor). Each role is the register's own Danish word with a plain English word beside it. kind is missing, with a note, where the register does not say. ownership_percent is the real share only when the register gives one. The register reports ownership in intervals (5, 10, 15, 20, 25, 33.33, 50, 66.67, 90, 100 percent), so the single number it holds is the bottom of an interval: it comes back as value null with range {low, high}, confidence derived. A holder without a share is missing. legal_form_class (sole_proprietor, aps, as, other), the advertising protection flag, and the register's main phone, always marked kind main_line.

Every value is {value, source, fetched_on, confidence}. confidence is stated (the register says so), derived (we worked it out, for example legal_form_class) or conflicting (two answers, listed in candidates, for example two employee intervals that disagree). A value the register does not hold has value null and missing true. Nothing is guessed.

## Not in this server

No storing, no crawl, no outreach, no other source, no region filter (the register has no region field, use a postcode range), no chain walk when an owner is a company (the answer says kind company).

## The event

register_lookup_completed fires on every call. Data properties: call, ok, source, session_id, actor_id (the ids only when they are real UUIDs, from tool arguments or headers X-Session-Id and X-Actor-Id). It also sends the plumbing the web front door sends: surface backend, actor_type agent, emitted_from virk_cvr_mcp, no person profile. Never a CVR number, a name or any text. ok means the register answered. A firm that is not found is ok true.

## Settings

ACCESS_SECRET (required), CVR_USERNAME, CVR_PASSWORD, CVR_BASE_URL (default http://distribution.virk.dk, the address Virk documents; set https if Virk serves it, because plain http sends the login unencrypted), POSTHOG_API_KEY, POSTHOG_HOST (default https://eu.i.posthog.com).

## Checked and not checked

Checked in tests with fixtures: query building, paging limits, reading a document shaped like the CVR-Indeks catalogue, provenance words, the event property set, the secret check.

Not checked: any call against the live feed. The login does not exist yet, so every field path in src/cvr.ts (the FIELDS constant and the readers) comes from the 2016 data catalogue and is unverified. The first live get_company by CVR number must be read against the fixture and the paths corrected in that one file. The sandbox reached distribution.virk.dk and got 401 with a Basic realm, which confirms the address and the login type only.

Virk may block badly built queries. This server caps page size at 50, refuses paging past 10000 firms, never scrolls, times out at 20 seconds and runs at most 3 register calls at once.
