import { describe, expect, it } from 'vitest'

import { thingKind } from '../thing-result.js'

// PAN-8319 WI-1: what a thing is, by the person's words first and the page's title second.
describe('thingKind', () => {
  it.each([
    ['A space game', null, 'game'],
    ['Make me a GAME', null, 'game'],
    ['A web page for my bakery', null, 'page'],
    ['Website for the choir', null, 'page'],
    ['A page about my favourite game', null, 'page'],
    ['Something nice', 'Star Hopper, the game', 'game'],
    ['A game with stars', 'My web site', 'game'],
    ['A birthday list', 'Birthdays', 'unknown'],
    ['Gamers and pages', null, 'unknown'],
    ['Космическая игра', null, 'unknown'],
  ])('%s, titled %s, is %s', (name, title, kind) => {
    expect(thingKind(name, title)).toBe(kind)
  })
})
