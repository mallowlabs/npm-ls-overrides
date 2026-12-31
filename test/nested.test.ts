import { describe, expect, it } from 'vitest'
import * as path from 'path'
import { analyzeOverrides, findUnusedOverrides } from '../src/index'
import { isRuleApplied, NpmExplainPackage } from '../src/npm'
import { flattenOverrides } from '../src/overrides'

describe('flattenOverrides', () => {
  it('should flatten nested overrides', () => {
    expect(flattenOverrides({
      foo: '1.0.0',
      '@scope/bar@^2.0.0': { '.': '2.0.1', baz: { qux: '3.0.0' } }
    })).toEqual([
      { key: 'foo', name: 'foo', value: '1.0.0', parents: [] },
      { key: '@scope/bar@^2.0.0', name: '@scope/bar', value: '2.0.1', parents: [] },
      { key: '@scope/bar@^2.0.0 > baz > qux', name: 'qux', value: '3.0.0', parents: ['@scope/bar', 'baz'] }
    ])
  })
})

describe('isRuleApplied', () => {
  // foo <- b <- a <- root
  const foo = (b: object = { dependents: [{ type: 'prod', name: 'b', spec: '1', from: { name: 'a', version: '1.0.0', location: 'a', dependents: [{ type: 'prod', name: 'a', spec: '1', from: { location: '/' } }] } }] }) => ({
    name: 'foo',
    version: '1.0.1',
    dependents: [
      { type: 'prod', name: 'foo', spec: '1.0.1', rawSpec: '1.0.0', overridden: true, from: { name: 'b', version: '1.0.0', location: 'b', ...b } }
    ]
  }) as unknown as NpmExplainPackage

  const isApplied = (overrides: Parameters<typeof flattenOverrides>[0], packageInfo = foo(), packageJson = {}) =>
    isRuleApplied(flattenOverrides(overrides)[0], packageInfo, packageJson)

  it('should match direct and indirect parents in order', () => {
    expect(isApplied({ foo: '1.0.1' })).toBe(true)
    expect(isApplied({ b: { foo: '1.0.1' } })).toBe(true)
    expect(isApplied({ a: { foo: '1.0.1' } })).toBe(true)
    expect(isApplied({ a: { b: { foo: '1.0.1' } } })).toBe(true)
    expect(isApplied({ b: { a: { foo: '1.0.1' } } })).toBe(false)
    expect(isApplied({ c: { foo: '1.0.1' } })).toBe(false)
  })

  it('should not match a rule with a different value', () => {
    expect(isApplied({ foo: '1.0.2' })).toBe(false)
  })

  it('should resolve references to direct dependencies', () => {
    expect(isApplied({ foo: '$foo' }, foo(), { dependencies: { foo: '1.0.1' } })).toBe(true)
    expect(isApplied({ foo: '$foo' }, foo(), { dependencies: { foo: '2.0.0' } })).toBe(false)
  })

  it('should assume parents exist when the details are omitted by circular dependencies', () => {
    expect(isApplied({ a: { foo: '1.0.1' } }, foo({ location: undefined }))).toBe(true)
  })
})

describe('nested overrides', () => {
  it('should check each rule separately', () => {
    const fixtureDir = path.resolve(__dirname, 'fixtures/npm/nested-example')
    const overrides = analyzeOverrides(fixtureDir)

    expect(overrides.flatMap(override => override.ruleKeys).sort()).toEqual([
      'debug@^2.0.0', 'debug@^2.0.0 > ms', 'express > send'
    ])
    expect(findUnusedOverrides(fixtureDir, overrides)).toEqual([
      { name: 'express > trim', version: '0.0.3' },
      { name: 'cookie > send', version: '0.19.1' }
    ])
  })
})
