import { api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useQuery } from '@tanstack/react-query'

/**
 * Which extra sign-in methods the server offers (signed out). `link` is the emailed link, behind
 * the email-link-signin flag on the server. False until the answer arrives and on any failure, so
 * a flags outage leaves the pages as they were.
 */
export function useAuthMethods(): { link: boolean } {
	const { data } = useQuery({
		queryKey: queryKeys.authMethods.all(),
		queryFn: () => api.auth.methods(),
		staleTime: 5 * 60 * 1000,
		retry: false,
	})
	return { link: data?.link === true }
}
