import { build } from 'esbuild'

// Two bundles: the server, and the one-off session log archive command that runs inside the same
// container (apps/dev/src/scripts/archive-session-logs.ts).
for (const [entry, outfile] of [
	['src/index.ts', 'dist/index.js'],
	['src/scripts/archive-session-logs.ts', 'dist/archive-session-logs.js'],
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
