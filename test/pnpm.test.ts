import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { analyzeOverrides, findUnusedOverrides } from '../src/index'
import { isPnpmRuleApplied, parsePnpmOverride, PnpmWhyPackageOutput } from '../src/pnpm'

describe('parsePnpmOverride', () => {
  it.each([
    ['foo', { name: 'foo' }, undefined],
    ['@scope/foo@^1.0.0', { name: '@scope/foo', range: '^1.0.0' }, undefined],
    ['foo@>=1.0.0 <2.0.0', { name: 'foo', range: '>=1.0.0 <2.0.0' }, undefined],
    ['foo@1 || >2', { name: 'foo', range: '1 || >2' }, undefined],
    ['a>foo', { name: 'foo' }, { name: 'a' }],
    ['a@>1>@scope/foo@<2', { name: '@scope/foo', range: '<2' }, { name: 'a', range: '>1' }]
  ])('should parse %s', (key, target, parent) => {
    expect(parsePnpmOverride(key, '1.0.0')).toMatchObject({ key, target, ...(parent && { parent }) })
    expect(parsePnpmOverride(key, '1.0.0').parent).toEqual(parent)
  })
})

describe('isPnpmRuleApplied', () => {
  const foo = (requires?: string, version = '1.2.3'): PnpmWhyPackageOutput => ({
    name: 'foo', version, path: '', dependents: [{ name: 'a', version: '2.0.0', requires }]
  })
  const isApplied = (key: string, value: string, packageInfo = foo('^1.0.0'), packageJson = {}) =>
    isPnpmRuleApplied(parsePnpmOverride(key, value), packageInfo, packageJson)

  it('should check the version range of the key', () => {
    expect(isApplied('foo@<1.2.3', '>=1.2.3')).toBe(true)
    expect(isApplied('foo@<1.2.3', '>=1.2.3', foo('^1.2.3'))).toBe(false)
  })

  it('should check the direct parent', () => {
    expect(isApplied('a>foo', '1.2.3')).toBe(true)
    expect(isApplied('a@^2>foo', '1.2.3')).toBe(true)
    expect(isApplied('a@^1>foo', '1.2.3')).toBe(false)
    expect(isApplied('b>foo', '1.2.3')).toBe(false)
  })

  it('should not match when the installed version is not the overriding one', () => {
    expect(isApplied('foo', '1.0.0')).toBe(false)
    expect(isApplied('foo', '1.0.0', foo())).toBe(false)
  })

  it('should not match when the original spec is the same as the value', () => {
    expect(isApplied('foo', '1.2.3', foo('1.2.3'))).toBe(false)
  })

  it('should assume the range matches when the original spec is unknown', () => {
    expect(isApplied('foo@<1.2.3', '>=1.2.3', foo())).toBe(true)
  })

  it('should resolve references and aliases', () => {
    expect(isApplied('foo', '$foo', foo('^1.0.0'), { dependencies: { foo: '1.2.3' } })).toBe(true)
    expect(isApplied('foo', '$foo', foo('^1.0.0'), { dependencies: { foo: '1.2.4' } })).toBe(false)
    expect(isApplied('bar', 'npm:foo@1.2.3')).toBe(true)
  })
})

describe('sources of pnpm overrides', () => {
  let dir: string

  const analyze = (version: string, settings: string, packageJson: object) => {
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    const why = JSON.stringify([{
      name: 'foo', version: '1.2.3', path: '',
      dependents: [{ name: 'a', version: '1.0.0', dependents: [{ name: 'x', version: '1.0.0', depField: 'dependencies' }] }]
    }])
    fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh
case "$1" in
  --version) echo '${version}';;
  config) echo '${settings}';;
  why) echo '${why}';;
esac
`, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '')
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson))

    const used = analyzeOverrides(dir)
    return { used, unused: findUnusedOverrides(dir, used).map(({ name }) => name) }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-ls-overrides-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('should read pnpm-workspace.yaml', () => {
    const { used, unused } = analyze('12.0.0', '{"foo":"1.2.3","bar":"1.0.0"}', {})
    expect(used[0].dependencyPaths).toEqual(['foo@1.2.3 > a@1.0.0 > x@1.0.0'])
    expect(unused).toEqual(['bar'])
  })

  it.each([
    ['10.30.0', '', []],
    ['11.0.0', 'undefined', ['foo']],
    ['12.0.0', 'null', ['foo']]
  ])('should respect whether pnpm %s reads the pnpm field in package.json', (version, settings, expected) => {
    expect(analyze(version, settings, { pnpm: { overrides: { foo: '1.2.3' } } }).unused).toEqual(expected)
  })

  it('should not report rules that remove dependencies', () => {
    expect(analyze('12.0.0', '{"foo":"1.2.3","a>bar":"-"}', {}).unused).toEqual([])
  })

  it('should treat the top-level overrides as unused', () => {
    expect(analyze('10.30.0', '', { overrides: { foo: '1.2.3' } }).unused).toEqual(['foo'])
  })
})
