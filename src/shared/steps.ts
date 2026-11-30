import { matchVerb, targetName } from './checks'
import type { Step } from './types'

export function describeStep(step: Step): string {
  switch (step.type) {
    case 'navigate':
      return `Go to ${step.url}`
    case 'click':
      return `Click ${step.text ? `“${step.text}” ` : ''}(${step.selector})`
    case 'fill':
      return `Type “${step.secret ? '••••••' : step.value}” into ${step.selector}`
    case 'select':
      return `Select “${step.value}” in ${step.selector}`
    case 'press':
      return `Press ${step.key} in ${step.selector}`
    case 'capture':
      return `Remember “${step.value}” from ${step.selector} as {{${step.name}}}`
    case 'check':
      return `Check ${targetName(step.selector)} ${matchVerb(step.match)} “${step.expected}”`
  }
}

/** What a screen reader hears when a step is recorded: its number, what it does, and for a check, how it went. */
export function announceStep(n: number, step: Step): string {
  const text = `Step ${n}: ${describeStep(step)}`
  if (step.type !== 'check' || !step.result) return text
  return `${text}. Check ${step.result.ok ? 'met' : 'not met'}`
}
