// The tidy-up that keeps an agent computer's small disk (about 4 GB) from filling with what
// Chromium and render runs leave behind. It is a plain shell script that the agent-server
// sends to the computer, so it costs no model tokens, reaches computers that were created
// before it existed, and never depends on an agent remembering to run it.
//
// It removes only two kinds of folder, and only when nothing has touched them for a day and no
// running program has them open:
//   - the temporary profiles in ~/.config/chromium-headless (one folder per headless run), and
//   - old folders directly under /tmp (render folders, Chromium's own temp folders).
// It never looks anywhere else, so uploaded files, the pnpm store and a running dev stack are
// out of its reach. Every run that acts adds one line to ~/.maskin-disk-cleanup.log with the
// free space before and after.

/** Free space under which a computer is cleaned even when it is not waking up. */
export const DISK_CLEANUP_LOW_FREE_MB = 1024

/** A folder with nothing changed inside for this long is old enough to go. */
export const DISK_CLEANUP_MIN_AGE_MINUTES = 24 * 60

/** How often a running computer is checked for low space, at most. */
export const DISK_CLEANUP_CHECK_INTERVAL_MS = 10 * 60_000

/** The command must finish well inside this on the computer. */
export const DISK_CLEANUP_TIMEOUT_S = 60

/**
 * wake: clean now, whatever the free space (a computer has just been woken).
 * check: clean only when free space is under the limit (a computer that is already running).
 */
export type DiskCleanupMode = 'wake' | 'check'

// POSIX sh, because the computer runs it with `sh -c` (dash). Reads MODE, LOW_MB, AGE_MIN and
// T (the /tmp folder) from the environment; buildDiskCleanupCommand sets them.
const SCRIPT = String.raw`
free_mb() { df -Pm "$HOME" | awk 'NR==2 {print $4}'; }
log="$HOME/.maskin-disk-cleanup.log"
rec="$HOME/.maskin-fetched"
before=$(free_mb)
if [ "$MODE" = check ] && [ "$before" -ge "$LOW_MB" ]; then exit 0; fi
me=$(id -u)
# Everything a running program has open or was started with, as one text to search in. One ls
# per program (not one readlink per open file), and ls goes on past a path it cannot read, which
# a single readlink over every path does not on every system.
used=$({
  cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' ' '
  echo
  for p in /proc/[0-9]*; do ls -ld "$p/cwd" "$p"/fd/* 2>/dev/null; done
})
# remove <folder>: only when nothing in it changed in AGE_MIN minutes, nothing running uses it,
# and no file fetched onto the computer is kept in it.
remove() {
  d=$1
  [ -d "$d" ] && [ ! -L "$d" ] || return 0
  case "$used" in *"$d"*) return 0 ;; esac
  [ -f "$rec" ] && grep -qF -- "$d/" "$rec" && return 0
  [ -z "$(find "$d" -mmin "-$AGE_MIN" -print -quit 2>/dev/null)" ] || return 0
  rm -rf -- "$d"
}
profiles="$HOME/.config/chromium-headless"
if [ -d "$profiles" ]; then
  find "$profiles" -mindepth 1 -maxdepth 1 -type d -user "$me" 2>/dev/null | while IFS= read -r d; do remove "$d"; done
fi
find "$T" -mindepth 1 -maxdepth 1 -type d -user "$me" 2>/dev/null | while IFS= read -r d; do
  case "$(basename "$d")" in
    .org.chromium.*|.com.google.Chrome.*) ;;
    .*|dbus-*|ssh-*|systemd-*|pulse-*|runtime-*|xfce*|xfsm*|hsperfdata_*|*pnpm*|node-compile-cache|maskin*) continue ;;
  esac
  remove "$d"
done
after=$(free_mb)
line="$(date -u +%Y-%m-%dT%H:%M:%SZ) mode=$MODE free_before_mb=$before free_after_mb=$after"
echo "$line"
{ echo "$line"; tail -n 199 "$log" 2>/dev/null || true; } > "$log.new" 2>/dev/null && mv -f "$log.new" "$log" 2>/dev/null
exit 0
`

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * The command to run on the computer (one /exec call). Prints one line, "<time> mode=<mode>
 * free_before_mb=<n> free_after_mb=<n>", when it cleaned or checked, and nothing when mode is
 * check and there is enough room. Always exits 0.
 *
 * The overrides exist so a test can point it at a scratch folder and a short age.
 */
export function buildDiskCleanupCommand(
	mode: DiskCleanupMode,
	overrides: { tmpDir?: string; lowMb?: number; ageMinutes?: number } = {},
): string {
	const env = [
		`MODE=${shellQuote(mode)}`,
		`LOW_MB=${Math.floor(overrides.lowMb ?? DISK_CLEANUP_LOW_FREE_MB)}`,
		`AGE_MIN=${Math.floor(overrides.ageMinutes ?? DISK_CLEANUP_MIN_AGE_MINUTES)}`,
		`T=${shellQuote(overrides.tmpDir ?? '/tmp')}`,
	].join(' ')
	return `${env}\n${SCRIPT}`
}
