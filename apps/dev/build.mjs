import { build } from 'esbuild'

// Bundles: the server, and the one-off commands that run inside the same container: the session
// log archive (src/scripts/archive-session-logs.ts) and the meaning-copy catch-up
// (src/scripts/embed-objects.ts) and the read-only email case report
// (src/scripts/list-email-case-duplicates.ts).
for (const [entry, outfile] of [
	['src/index.ts', 'dist/index.js'],
	['src/scripts/archive-session-logs.ts', 'dist/archive-session-logs.js'],
	['src/scripts/embed-objects.ts', 'dist/embed-objects.js'],
	['src/scripts/list-email-case-duplicates.ts', 'dist/list-email-case-duplicates.js'],
]) {
	await build({
		entryPoints: [entry],
		bundle: true,
		platform: 'node',
		target: 'node20',
		format: 'esm',
		outfile,
		sourcemap: true,
		// Only externalize packages with native bindings that can't be bundled
		external: ['dockerode', 'postgres', 'bcryptjs', 'cpu-features', 'ssh2'],
		banner: {
			js: "import { createRequire as __createBannerRequire } from 'module'; const require = __createBannerRequire(import.meta.url);",
		},
	})
}
