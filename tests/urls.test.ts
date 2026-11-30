import { describe, expect, it } from 'vitest'
import { retarget } from '../src/main/urls'
import type { Step } from '../src/shared/types'

describe('retarget', () => {
  it('opens pages of the recorded site at the environment, keeping their path', () => {
    const steps: Step[] = [
      { type: 'navigate', url: 'https://farm.example/eggs?size=l#top', at: 0 },
      { type: 'click', selector: '#buy', at: 1 },
      { type: 'navigate', url: 'https://farm.example/checkout', at: 2 },
      { type: 'navigate', url: 'https://pay.example/card', at: 3 },
      // same host, another port: another site
      { type: 'navigate', url: 'https://farm.example:8443/admin', at: 4 }
    ]
    expect(retarget('https://farm.example/eggs?size=l#top', steps, 'http://localhost:3000')).toEqual({
      startUrl: 'http://localhost:3000/eggs?size=l#top',
      steps: [
        { type: 'navigate', url: 'http://localhost:3000/eggs?size=l#top', at: 0 },
        { type: 'click', selector: '#buy', at: 1 },
        { type: 'navigate', url: 'http://localhost:3000/checkout', at: 2 },
        { type: 'navigate', url: 'https://pay.example/card', at: 3 },
        { type: 'navigate', url: 'https://farm.example:8443/admin', at: 4 }
      ]
    })
  })

  it('refuses tests that open a file', () => {
    expect(() => retarget('file:///tmp/a.html', [], 'https://farm.example')).toThrow('can’t run against an environment')
  })
})
