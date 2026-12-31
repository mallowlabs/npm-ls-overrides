import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { analyzeOverrides, main } from '../src/index'

describe('analysis failures', () => {
  let dir: string

  const writePackageJson = (content: object) =>
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', ...content }))

  // Put a fake pnpm first in PATH so that the result doesn't depend on the installed version
  const stubPnpm = (script: string) => {
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '')
  }

  const runMain = () => {
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'npm-ls-overrides', dir])
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`)
    })
    try {
      main()
    } catch (error) {
      if (exit.mock.calls.length === 0) throw error
    }
    return exit.mock.calls[0]?.[0] ?? 0
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-ls-overrides-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('should exit with 2 when package.json is missing', () => {
    expect(() => analyzeOverrides(dir)).toThrow('package.json not found')
    expect(runMain()).toBe(2)
  })

  it('should exit with 2 when npm dependencies are not installed', () => {
    writePackageJson({ dependencies: { honkit: '6.0.3' }, overrides: { send: '0.19.1' } })
    expect(() => analyzeOverrides(dir)).toThrow('Dependencies are not installed')
    expect(runMain()).toBe(2)
  })

  it('should exit with 1 when all npm overrides are unused', () => {
    writePackageJson({ overrides: { send: '0.19.1' } })
    expect(analyzeOverrides(dir)).toEqual([])
    expect(runMain()).toBe(1)
  })

  it('should exit with 2 when npm is not available', () => {
    writePackageJson({ overrides: { send: '0.19.1' } })
    vi.stubEnv('PATH', dir)
    expect(() => analyzeOverrides(dir)).toThrow("Failed to run 'npm explain")
    expect(runMain()).toBe(2)
  })

  it('should exit with 2 when pnpm fails', () => {
    writePackageJson({ overrides: { send: '0.19.1' } })
    stubPnpm('echo boom >&2; exit 1')
    expect(() => analyzeOverrides(dir)).toThrow('boom')
    expect(runMain()).toBe(2)
  })

  it('should exit with 2 when pnpm output format is not supported', () => {
    writePackageJson({ overrides: { send: '0.19.1' } })
    stubPnpm(`case "$1" in config) echo '{"send":"0.19.1"}';; *) echo '[{"name":"example","dependencies":{}}]';; esac`)
    expect(() => analyzeOverrides(dir)).toThrow('upgrade pnpm')
    expect(runMain()).toBe(2)
  })

  it('should exit with 1 when all pnpm overrides are unused', () => {
    writePackageJson({ overrides: { send: '0.19.1' } })
    stubPnpm(`case "$1" in config) echo '{"send":"0.19.1"}';; *) echo '[]';; esac`)
    expect(analyzeOverrides(dir)).toEqual([])
    expect(runMain()).toBe(1)
  })
})
