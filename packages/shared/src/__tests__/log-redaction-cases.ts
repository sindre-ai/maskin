/**
 * Real-looking session log lines and the exact text each must become once masked.
 *
 * One list, read by both masker test files: packages/shared (log-redaction.test.ts) and apps/dev
 * (session-log-redactor.test.ts). A change to the masker that lets a secret through, or eats an
 * id or a JSON key, fails one of these cases before it ships.
 *
 * Every value here is made up. None of it is, or was ever, a real secret.
 */

export interface LogRedactionCase {
	name: string
	/** The log line as the session would store it. */
	input: string
	/** The exact text the masker must return. */
	expected: string
	/** Substrings that must not survive in the output. Each one must appear in `input`. */
	secrets: string[]
	/** Ids that sit next to a secret and must stay readable: user, host, header or cookie name. */
	keeps?: string[]
	/** Keychain values the session was launched with, by env var name (masked by exact match). */
	keychain?: Record<string, string>
	/** The line is one JSON document (stream-json): the output must still parse. */
	json?: boolean
}

const GH = 'ghp_0123456789abcdefABCDEF'
const GH_PAT = 'github_pat_FAKE0123456789abcdefghij'
const ANTHROPIC = 'sk-ant-api03-FAKE0123456789abcdef'
const OPENAI = 'sk-FAKE0123456789abcdefghijkl'
const ANK = 'ank_0123456789abcdefABCD'
const MAT = 'mat_FAKE0123456789abcdef_ghij'
const SLACK = 'xoxb-0000000000-FAKE0000000000'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.ZmFrZXNpZ25hdHVyZTEyMzQ1'
const BEARER = 'fakeBearer0123456789abcdef'

export const LOG_REDACTION_CASES: LogRedactionCase[] = [
	// API keys
	{
		name: 'GitHub token in prose',
		input: `cloning with ${GH} now`,
		expected: 'cloning with [REDACTED] now',
		secrets: [GH],
	},
	{
		name: 'GitHub fine-grained token in an env assignment',
		input: `GITHUB_TOKEN=${GH_PAT}`,
		expected: 'GITHUB_TOKEN=[REDACTED]',
		secrets: [GH_PAT],
		keeps: ['GITHUB_TOKEN'],
	},
	{
		name: 'Anthropic key in a stream-json line',
		input: `{"type":"assistant","text":"key ${ANTHROPIC} used"}`,
		expected: '{"type":"assistant","text":"key [REDACTED] used"}',
		secrets: [ANTHROPIC],
		keeps: ['"type":"assistant"'],
		json: true,
	},
	{
		name: 'OpenAI-style key in argv',
		input: `node run.js --api-key ${OPENAI} --verbose`,
		expected: 'node run.js --api-key [REDACTED] --verbose',
		secrets: [OPENAI],
		keeps: ['--api-key', '--verbose'],
	},
	{
		name: 'Maskin agent key and agent token',
		input: `x-key: ${ANK} / ${MAT}`,
		expected: 'x-key: [REDACTED] / [REDACTED]',
		secrets: [ANK, MAT],
	},
	{
		name: 'Slack token',
		input: `slack auth ok with ${SLACK}`,
		expected: 'slack auth ok with [REDACTED]',
		secrets: [SLACK],
	},
	{
		name: 'token right after a JSON newline escape',
		input: String.raw`{"type":"user","content":"line one\n${GH}\nline three"}`,
		expected: String.raw`{"type":"user","content":"line one\n[REDACTED]\nline three"}`,
		secrets: [GH],
		keeps: [String.raw`line one\n`, String.raw`\nline three`],
		json: true,
	},
	{
		name: 'token right after a JSON tab escape',
		input: String.raw`{"type":"user","content":"\t${ANTHROPIC}"}`,
		expected: String.raw`{"type":"user","content":"\t[REDACTED]"}`,
		secrets: [ANTHROPIC],
		json: true,
	},
	{
		name: 'token right after a unicode escape',
		// A plain string, not String.raw: the backslash is written out so the line really holds \u003d.
		input: `{"env":"TOKEN\\u003d${GH}"}`,
		expected: '{"env":"TOKEN\\u003d[REDACTED]"}',
		secrets: [GH],
		keeps: ['TOKEN'],
		json: true,
	},

	// JWTs
	{
		name: 'JWT in prose',
		input: `session jwt ${JWT} expired`,
		expected: 'session jwt [REDACTED] expired',
		secrets: [JWT],
	},
	{
		name: 'JWT as a JSON value keeps the keys',
		input: `{"access_token":"${JWT}","expires_in":3600}`,
		expected: '{"access_token":"[REDACTED]","expires_in":3600}',
		secrets: [JWT],
		keeps: ['access_token', 'expires_in', '3600'],
		json: true,
	},

	// Git URLs with credentials
	{
		name: 'git URL with a GitHub token as the password',
		input: `git clone https://x-access-token:${GH}@github.com/acme/app.git`,
		expected: 'git clone https://x-access-token:[REDACTED]@github.com/acme/app.git',
		secrets: [GH],
		keeps: ['x-access-token', 'github.com/acme/app.git'],
	},
	{
		name: 'git URL with a token as the user name',
		input: `git fetch https://${GH}@github.com/acme/app.git`,
		expected: 'git fetch https://[REDACTED]@github.com/acme/app.git',
		secrets: [GH],
		keeps: ['github.com/acme/app.git'],
	},
	{
		name: 'git URL with a password that has no shape',
		input:
			'git remote add origin https://deploy-bot:s3cr3tPassw0rd@gitlab.example.com/acme/app.git',
		expected: 'git remote add origin https://deploy-bot:[REDACTED]@gitlab.example.com/acme/app.git',
		secrets: ['s3cr3tPassw0rd'],
		keeps: ['deploy-bot', 'gitlab.example.com/acme/app.git'],
	},
	{
		name: 'git URL with a raw @ inside the password',
		input: 'git clone https://ci:p@ss-w0rd-9x@git.example.com/acme/app.git',
		expected: 'git clone https://ci:[REDACTED]@git.example.com/acme/app.git',
		secrets: ['p@ss-w0rd-9x', 'ss-w0rd-9x'],
		keeps: ['ci', 'git.example.com/acme/app.git'],
	},
	{
		name: 'git URL inside a JSON string with escaped quotes',
		input: String.raw`{"type":"user","content":"remote: \"https://oauth2:glpat-FAKEFAKE0123@gitlab.example.com/acme/app.git\"\nnext line"}`,
		expected: String.raw`{"type":"user","content":"remote: \"https://oauth2:[REDACTED]@gitlab.example.com/acme/app.git\"\nnext line"}`,
		secrets: ['glpat-FAKEFAKE0123'],
		keeps: ['oauth2', 'gitlab.example.com/acme/app.git', String.raw`\nnext line`],
		json: true,
	},
	{
		name: 'git URL right after a JSON newline escape',
		input: String.raw`{"text":"cloning\nhttps://bot:hunter2hunter2@git.example.com/x.git"}`,
		expected: String.raw`{"text":"cloning\nhttps://bot:[REDACTED]@git.example.com/x.git"}`,
		secrets: ['hunter2hunter2'],
		keeps: ['bot', 'git.example.com/x.git', String.raw`cloning\nhttps`],
		json: true,
	},

	// Database URLs with passwords
	{
		name: 'postgres URL',
		input: 'DATABASE_URL=postgres://maskin_app:pg-pass-0123-fake@db.internal:5432/maskin',
		expected: 'DATABASE_URL=postgres://maskin_app:[REDACTED]@db.internal:5432/maskin',
		secrets: ['pg-pass-0123-fake'],
		keeps: ['DATABASE_URL', 'maskin_app', 'db.internal:5432/maskin'],
	},
	{
		name: 'mongodb+srv URL with a query string',
		input: 'mongodb+srv://reader:Fake-Mongo-Pass1@cluster0.example.net/app?retryWrites=true',
		expected: 'mongodb+srv://reader:[REDACTED]@cluster0.example.net/app?retryWrites=true',
		secrets: ['Fake-Mongo-Pass1'],
		keeps: ['reader', 'cluster0.example.net/app?retryWrites=true'],
	},
	{
		name: 'redis URL with no user name',
		input: 'redis://:fake-redis-pass-77@cache.internal:6379/0',
		expected: 'redis://:[REDACTED]@cache.internal:6379/0',
		secrets: ['fake-redis-pass-77'],
		keeps: ['cache.internal:6379/0'],
	},
	{
		name: 'database URL with a percent-encoded password',
		input: 'mysql://app:p%40ss%2Fword-fake@db.internal/app',
		expected: 'mysql://app:[REDACTED]@db.internal/app',
		secrets: ['p%40ss%2Fword-fake'],
		keeps: ['app', 'db.internal/app'],
	},
	{
		name: 'database URL in a JSON env dump',
		input: '{"env":{"DATABASE_URL":"postgres://app:fakepw12345@db:5432/app","PORT":"3000"}}',
		expected: '{"env":{"DATABASE_URL":"postgres://app:[REDACTED]@db:5432/app","PORT":"3000"}}',
		secrets: ['fakepw12345'],
		keeps: ['DATABASE_URL', 'PORT', '3000'],
		json: true,
	},
	{
		name: 'database URL in JSON inside a JSON string',
		input: String.raw`{"result":"{\"url\":\"postgres://app:fakepw12345@db:5432/app\"}"}`,
		expected: String.raw`{"result":"{\"url\":\"postgres://app:[REDACTED]@db:5432/app\"}"}`,
		secrets: ['fakepw12345'],
		keeps: ['app', 'db:5432/app'],
		json: true,
	},
	{
		name: 'database URL that is only a placeholder is left as written',
		input: 'DATABASE_URL=postgres://app:${DB_PASSWORD}@db:5432/app',
		expected: 'DATABASE_URL=postgres://app:${DB_PASSWORD}@db:5432/app',
		secrets: [],
		keeps: ['${DB_PASSWORD}'],
	},

	// Cookies
	{
		name: 'Cookie header keeps the cookie names',
		input: 'Cookie: session=abc123fakesession; theme=dark; csrftoken=fakecsrf0987',
		expected: 'Cookie: session=[REDACTED]; theme=[REDACTED]; csrftoken=[REDACTED]',
		secrets: ['abc123fakesession', 'dark', 'fakecsrf0987'],
		keeps: ['session=', 'theme=', 'csrftoken='],
	},
	{
		name: 'Set-Cookie header keeps the attributes',
		input:
			'Set-Cookie: sid=fakeSessionId0123456789; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure',
		expected:
			'Set-Cookie: sid=[REDACTED]; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure',
		secrets: ['fakeSessionId0123456789'],
		keeps: ['sid=', 'Path=/', 'Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'HttpOnly', 'Secure'],
	},
	{
		name: 'cookie header in a JSON headers object',
		input: '{"headers":{"cookie":"sid=fakeSessionId0123; lang=en"},"status":200}',
		expected: '{"headers":{"cookie":"sid=[REDACTED]; lang=[REDACTED]"},"status":200}',
		secrets: ['fakeSessionId0123'],
		keeps: ['"cookie"', 'sid=', 'lang=', '"status":200'],
		json: true,
	},
	{
		name: 'Cookie and Set-Cookie in a stream-json line with escaped quotes and newlines',
		input: String.raw`{"type":"user","content":"curl -H \"Cookie: sid=fakeSessionId0123; lang=en\" https://app.example.com\nHTTP/1.1 200 OK\nSet-Cookie: refresh=fakeRefresh0456; Path=/; HttpOnly\n"}`,
		expected: String.raw`{"type":"user","content":"curl -H \"Cookie: sid=[REDACTED]; lang=[REDACTED]\" https://app.example.com\nHTTP/1.1 200 OK\nSet-Cookie: refresh=[REDACTED]; Path=/; HttpOnly\n"}`,
		secrets: ['fakeSessionId0123', 'fakeRefresh0456', 'lang=en'],
		keeps: ['sid=', 'refresh=', 'Path=/', 'HttpOnly', 'https://app.example.com'],
		json: true,
	},
	{
		name: 'a Cookie line with no cookie pair is left alone',
		input: 'Cookie: none',
		expected: 'Cookie: none',
		secrets: [],
	},

	// Authorization headers
	{
		name: 'Bearer header in a curl command',
		input: `curl -H "Authorization: Bearer ${BEARER}" https://api.example.com/v1/me`,
		expected: 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com/v1/me',
		secrets: [BEARER],
		keeps: ['Authorization', 'Bearer', 'https://api.example.com/v1/me'],
	},
	{
		name: 'Basic header',
		input: 'Authorization: Basic ZmFrZXVzZXI6ZmFrZXBhc3M=',
		expected: 'Authorization: Basic [REDACTED]',
		secrets: ['ZmFrZXVzZXI6ZmFrZXBhc3M='],
		keeps: ['Authorization', 'Basic'],
	},
	{
		name: 'lower-case header with the token scheme',
		input: 'authorization: token fakeToken0123456789',
		expected: 'authorization: token [REDACTED]',
		secrets: ['fakeToken0123456789'],
		keeps: ['authorization', 'token'],
	},
	{
		name: 'Proxy-Authorization header',
		input: 'Proxy-Authorization: Basic ZmFrZTpmYWtl',
		expected: 'Proxy-Authorization: Basic [REDACTED]',
		secrets: ['ZmFrZTpmYWtl'],
		keeps: ['Proxy-Authorization', 'Basic'],
	},
	{
		name: 'Authorization key in a JSON headers object',
		input: `{"headers":{"Authorization":"Bearer ${BEARER}","Accept":"application/json"}}`,
		expected: '{"headers":{"Authorization":"Bearer [REDACTED]","Accept":"application/json"}}',
		secrets: [BEARER],
		keeps: ['Authorization', 'Accept', 'application/json'],
		json: true,
	},
	{
		name: 'Authorization header in a stream-json line with escaped quotes',
		input: String.raw`{"type":"user","content":"curl -H \"Authorization: Bearer ${BEARER}\" -H \"Accept: */*\" https://api.example.com"}`,
		expected: String.raw`{"type":"user","content":"curl -H \"Authorization: Bearer [REDACTED]\" -H \"Accept: */*\" https://api.example.com"}`,
		secrets: [BEARER],
		keeps: ['Authorization', 'Bearer', 'Accept', 'https://api.example.com'],
		json: true,
	},
	{
		name: 'Authorization key in JSON inside a JSON string',
		input: String.raw`{"result":"{\"headers\":{\"Authorization\":\"Bearer ${BEARER}\"}}"}`,
		expected: String.raw`{"result":"{\"headers\":{\"Authorization\":\"Bearer [REDACTED]\"}}"}`,
		secrets: [BEARER],
		keeps: ['Authorization', 'Bearer'],
		json: true,
	},
	{
		name: 'Bearer header that carries a JWT',
		input: `Authorization: Bearer ${JWT}`,
		expected: 'Authorization: Bearer [REDACTED]',
		secrets: [JWT],
		keeps: ['Authorization', 'Bearer'],
	},
	{
		name: 'Bearer header that names an env var is left as written',
		input: 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user',
		expected: 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user',
		secrets: [],
		keeps: ['$GITHUB_TOKEN'],
	},

	// A key saved in the Keychain that has no shape: masked by exact match, then the shapes.
	{
		name: 'saved key with no shape, printed twice',
		input: 'acme said plain-secret-without-shape twice: plain-secret-without-shape',
		expected:
			'acme said [REDACTED · KEYCHAIN_BYO_APIKEY_ACME] twice: [REDACTED · KEYCHAIN_BYO_APIKEY_ACME]',
		secrets: ['plain-secret-without-shape'],
		keychain: { KEYCHAIN_BYO_APIKEY_ACME: 'plain-secret-without-shape' },
	},
	{
		name: 'saved password inside a database URL',
		input: 'postgres://app:hunter2-fake-pw@db/app',
		expected: 'postgres://app:[REDACTED · KEYCHAIN_BYO_APIKEY_DB]@db/app',
		secrets: ['hunter2-fake-pw'],
		keeps: ['app', 'db/app'],
		keychain: { KEYCHAIN_BYO_APIKEY_DB: 'hunter2-fake-pw' },
	},
	{
		name: 'saved key with a quote in it, inside a stream-json line',
		input: String.raw`{"type":"assistant","text":"pa\"ss-fake-0123 was used"}`,
		expected: '{"type":"assistant","text":"[REDACTED · KEYCHAIN_BYO_APIKEY_Q] was used"}',
		secrets: ['ss-fake-0123'],
		keeps: ['"type":"assistant"', 'was used'],
		keychain: { KEYCHAIN_BYO_APIKEY_Q: 'pa"ss-fake-0123' },
		json: true,
	},

	// Lines that carry no secret and must come back byte for byte.
	{
		name: 'token counters in a stream-json result',
		input:
			'{"type":"result","usage":{"input_tokens":123,"output_tokens":45,"cache_read_input_tokens":9000}}',
		expected:
			'{"type":"result","usage":{"input_tokens":123,"output_tokens":45,"cache_read_input_tokens":9000}}',
		secrets: [],
		json: true,
	},
	{
		name: 'keys that only start like a header name',
		input: '{"type":"system","cookies":3,"authorization_required":true}',
		expected: '{"type":"system","cookies":3,"authorization_required":true}',
		secrets: [],
		json: true,
	},
	{
		name: 'WWW-Authenticate challenge',
		input: 'WWW-Authenticate: Bearer realm="api"',
		expected: 'WWW-Authenticate: Bearer realm="api"',
		secrets: [],
	},
	{
		name: 'URLs without credentials',
		input:
			'git clone git@github.com:acme/app.git; ssh://git@github.com:22/acme/app.git; http://localhost:3000/api/health; https://github.com/acme/app.git',
		expected:
			'git clone git@github.com:acme/app.git; ssh://git@github.com:22/acme/app.git; http://localhost:3000/api/health; https://github.com/acme/app.git',
		secrets: [],
	},
]
