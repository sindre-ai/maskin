import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useUpdateActor } from '@/hooks/use-actors'
import { trackEvent } from '@/lib/analytics'
import { getStoredActor } from '@/lib/auth'
import { getLanguageChoice, getUiLanguage, setLanguageChoice } from '@/lib/ui-language'
import { type LanguageChoice, languageChoiceSchema } from '@maskin/shared'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

type ChoiceValue = 'device' | 'da' | 'en'

function toChoice(value: ChoiceValue): LanguageChoice {
	const parsed = languageChoiceSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/** Settings row for the interface language: Device (default), Danish or English. */
export function LanguageSelect() {
	const { t } = useTranslation()
	const updateActor = useUpdateActor()
	const actorId = getStoredActor()?.id
	const current: ChoiceValue = getLanguageChoice() ?? 'device'

	const handleChange = (value: string) => {
		if (!actorId) return
		const next = toChoice(value as ChoiceValue)
		const previous = getLanguageChoice()
		const from = getUiLanguage()
		// Show it at once; the save below makes it stick on every device.
		setLanguageChoice(next)
		const to = getUiLanguage()
		if (from !== to) {
			trackEvent('language_changed', {
				from,
				to,
				source: next === null ? 'device' : 'setting',
				surface: 'web',
			})
		}
		updateActor.mutate(
			{ id: actorId, data: { language: next } },
			{
				onSuccess: () => toast.success(t('settings.language.saved')),
				onError: () => {
					setLanguageChoice(previous)
					toast.error(t('shared:error.saveFailed'))
				},
			},
		)
	}

	return (
		<Select value={current} onValueChange={handleChange} disabled={!actorId}>
			<SelectTrigger aria-label={t('shared:language.label')} className="w-full lg:w-56">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="device">{t('shared:language.choice.device')}</SelectItem>
				<SelectItem value="da">{t('shared:language.choice.danish')}</SelectItem>
				<SelectItem value="en">{t('shared:language.choice.english')}</SelectItem>
			</SelectContent>
		</Select>
	)
}
