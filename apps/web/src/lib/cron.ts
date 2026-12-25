// The schedule helpers live in @maskin/shared so the app and the agent tools read a cron the same way.
import {
	describeCopenhagenDateTime as describeDateTime,
	describeCronExpression as describeExpression,
	describeCronSchedule as describeSchedule,
} from '@maskin/shared'
import type { ParsedCron } from '@maskin/shared'
import { getUiLanguage } from './ui-language'

export {
	COPENHAGEN_TIME_ZONE,
	copenhagenDateAndTime,
	copenhagenParts,
	copenhagenWallToInstant,
	cronCopenhagenToUtc,
	cronUtcToCopenhagen,
	formatCopenhagenStamp,
	nextCronFire,
	parseCronExpression,
} from '@maskin/shared'
export type { CopenhagenParts, CronFrequency, ParsedCron } from '@maskin/shared'

// The three describe helpers read the language the interface shows (Danish gives "hver dag kl.
// 09:00", English keeps "every day at 09:00"), so every screen words a schedule the same way.
export function describeCronExpression(expr: string, now?: Date): string {
	return describeExpression(expr, now, getUiLanguage())
}

export function describeCronSchedule(parsed: ParsedCron): string {
	return describeSchedule(parsed, getUiLanguage())
}

export function describeCopenhagenDateTime(date: Date, now?: Date): string {
	return describeDateTime(date, now, getUiLanguage())
}
