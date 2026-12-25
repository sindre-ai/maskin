// Danish twin of leftovers.en.ts. Loaded only when Danish is shown.
const files = import.meta.glob<Record<string, string>>('./leftovers/*.da.json', {
	eager: true,
	import: 'default',
})

export default Object.assign({}, ...Object.values(files)) as Record<string, string>
