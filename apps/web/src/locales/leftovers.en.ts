// Wording for the screens no area task claims (home, onboarding, notifications, meetings, targets,
// shared parts, errors). One JSON file per group in ./leftovers, merged here, so groups never edit
// the same file. Keys are prefixed with the group name.
const files = import.meta.glob<Record<string, string>>('./leftovers/*.en.json', {
	eager: true,
	import: 'default',
})

export default Object.assign({}, ...Object.values(files)) as Record<string, string>
