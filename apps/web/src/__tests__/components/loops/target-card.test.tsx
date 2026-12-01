import { TargetCard, targetSourceLabel } from '@/components/loops/target-card'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('TargetCard figures', () => {
	it('shows large figures with a thousands separator', () => {
		render(
			<TargetCard target={{ label: 'DKK awarded', source: 'plain', actual: 0, target: 992880 }} />,
		)
		const group = (1000).toLocaleString().replace(/\d/g, '')
		expect(screen.getByText(`0 of 992${group}880`)).toBeInTheDocument()
	})
})

describe('TargetCard source line', () => {
	it('shows a source written as a sentence, with its read date', () => {
		const basis = 'Week of 23 Nov: 2 of 26 commitment-days kept. Read 30 Nov.'
		render(<TargetCard target={{ label: 'Commitments', source: basis, actual: 2, target: 26 }} />)
		expect(screen.getByText(`Source: ${basis}`)).toBeInTheDocument()
	})

	it('does not show a metric or event key as a label', () => {
		render(
			<TargetCard
				target={{ label: 'Merged', source: 'metric:tasks.merged', actual: 1, target: 2 }}
			/>,
		)
		expect(screen.queryByText(/Source:/)).not.toBeInTheDocument()
	})

	it('reads blank and key sources as no label', () => {
		expect(targetSourceLabel('  Tasks  ')).toBe('Tasks')
		expect(targetSourceLabel('event:session-completed')).toBeNull()
		expect(targetSourceLabel('Metric:tasks.merged')).toBeNull()
		expect(targetSourceLabel('  ')).toBeNull()
		expect(targetSourceLabel(undefined)).toBeNull()
	})
})
