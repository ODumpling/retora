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
