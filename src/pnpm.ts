import { execSync } from 'child_process';
import * as path from 'path';
import * as semver from 'semver';
import { PackageOverride, PackageJson } from './index';
import { flattenOverrides } from './overrides';

export interface PnpmWhyDependent {
  name: string;
  version: string;
  requires?: string; // Original version spec before overriding (pnpm 12 or later, only when installed)
  depField?: string; // e.g., "dependencies", "devDependencies"
  dependents?: PnpmWhyDependent[]; // For reverse tree
}

export interface PnpmWhyPackageOutput {
  name: string;
  version: string;
  path: string;
  dependents?: PnpmWhyDependent[]; // The reverse dependency tree
}

interface PackageSelector {
  name: string;
  range?: string;
}

export interface PnpmOverrideRule {
  key: string; // The key in overrides (e.g., "foo@^1.0.0>bar@<2.0.0")
  target: PackageSelector;
  parent?: PackageSelector;
  value: string;
  alias?: string; // Actual package name if the value is an npm alias
  ignored: boolean; // True if pnpm doesn't read the place where the rule is defined
}

/**
 * Collect override rules from pnpm-workspace.yaml and package.json
 */
export function getPnpmOverrideRules(targetDir: string, packageJson: PackageJson): PnpmOverrideRule[] {
  const settings = getOverridesSetting(targetDir);
  const legacyOverrides = packageJson.pnpm?.overrides ?? {};
  // pnpm 11 or later ignores the pnpm field in package.json
  const readsPnpmField = Object.keys(legacyOverrides).length > 0 &&
    semver.lt(runPnpm(targetDir, '--version').trim(), '11.0.0-0');

  const rules = new Map<string, PnpmOverrideRule>();
  // pnpm never reads the top-level overrides field, which is for npm
  for (const { key, value } of flattenOverrides(packageJson.overrides)) {
    rules.set(key, parsePnpmOverride(key, value, true));
  }
  for (const [key, value] of Object.entries(legacyOverrides)) {
    rules.set(key, parsePnpmOverride(key, value, !readsPnpmField));
  }
  for (const [key, value] of Object.entries(settings)) {
    rules.set(key, parsePnpmOverride(key, value));
  }
  // "-" removes the dependency from the tree, so there is no way to tell whether the rule is applied
  return [...rules.values()].filter(rule => rule.ignored || rule.value !== '-');
}

/**
 * Parse an entry of overrides
 */
export function parsePnpmOverride(key: string, value: string, ignored = false): PnpmOverrideRule {
  // ">" is also used in version ranges such as "foo@>=1.0.0" and "foo@1 || >2"
  const delimiter = key.search(/[^ |@]>/);
  const parent = delimiter >= 0 ? parseSelector(key.substring(0, delimiter + 1)) : undefined;
  const target = parseSelector(delimiter >= 0 ? key.substring(delimiter + 2) : key);
  const alias = value.startsWith('npm:') ? parseSelector(value.substring(4)).name : undefined;

  return { key, target, parent, value, alias, ignored };
}

function parseSelector(selector: string): PackageSelector {
  const trimmed = selector.trim();
  const atIndex = trimmed.indexOf('@', 1);
  return atIndex > 0
    ? { name: trimmed.substring(0, atIndex), range: trimmed.substring(atIndex + 1) }
    : { name: trimmed };
}

/**
 * Check if an override rule is applied to the package
 */
export function isPnpmRuleApplied(rule: PnpmOverrideRule, packageInfo: PnpmWhyPackageOutput, packageJson: PackageJson): boolean {
  if (rule.ignored || packageInfo.name !== (rule.alias ?? rule.target.name)) {
    return false;
  }

  const value = resolveReference(rule.value, packageJson);
  if (semver.validRange(value) && !semver.satisfies(packageInfo.version, value, { includePrerelease: true })) {
    return false;
  }

  return (packageInfo.dependents ?? []).some(dependent => {
    if (rule.parent && !matchesParent(rule.parent, dependent)) {
      return false;
    }
    if (dependent.requires === undefined) {
      // The original spec is unknown. Assume that the rule is applied to avoid false positives.
      return true;
    }
    return dependent.requires !== value && intersects(rule.target.range, dependent.requires);
  });
}

function resolveReference(value: string, packageJson: PackageJson): string {
  if (!value.startsWith('$')) {
    return value;
  }
  const name = value.substring(1);
  return packageJson.dependencies?.[name] ??
    packageJson.devDependencies?.[name] ??
    packageJson.optionalDependencies?.[name] ??
    value;
}

function matchesParent(parent: PackageSelector, dependent: PnpmWhyDependent): boolean {
  if (parent.name !== dependent.name) {
    return false;
  }
  if (!parent.range || !semver.validRange(parent.range) || !semver.valid(dependent.version)) {
    return true;
  }
  return semver.satisfies(dependent.version, parent.range, { includePrerelease: true });
}

function intersects(range: string | undefined, spec: string): boolean {
  if (!range || !semver.validRange(range) || !semver.validRange(spec)) {
    return true;
  }
  return semver.intersects(range, spec, { includePrerelease: true });
}

/**
 * Analyze pnpm package overrides
 * @param targetDir - The directory containing package.json
 * @param packageJson - The parsed package.json content
 * @returns Array of package overrides
 * @throws If a pnpm command fails or its output format is not supported
 */
export function analyzePnpmOverrides(targetDir: string, packageJson: PackageJson): PackageOverride[] {
  const rules = getPnpmOverrideRules(targetDir, packageJson).filter(rule => !rule.ignored);
  if (rules.length === 0) {
    return [];
  }

  const packageNames = new Set(rules.map(rule => rule.alias ?? rule.target.name));
  // -r is required to include workspace packages
  const args = `why -r ${[...packageNames].join(' ')} --json`;
  const pnpmWhyOutputs: PnpmWhyPackageOutput[] = parseJson(runPnpm(targetDir, args), args);

  // An empty array means that none of the packages are in the tree.
  // Entries without 'dependents' come from older pnpm versions, which don't output a reverse tree.
  if (!Array.isArray(pnpmWhyOutputs) || (pnpmWhyOutputs.length > 0 && !pnpmWhyOutputs[0].dependents)) {
    throw new Error(
      `The output from 'pnpm why' command does not match the expected format. ` +
      `This might be due to an older pnpm version. ` +
      `Please upgrade pnpm to at least 10.30.0.`
    );
  }

  const overrides: PackageOverride[] = [];
  for (const packageInfo of pnpmWhyOutputs) {
    const appliedRules = rules.filter(rule => isPnpmRuleApplied(rule, packageInfo, packageJson));
    if (appliedRules.length === 0) {
      continue;
    }

    const aliasRule = appliedRules.find(rule => rule.alias && rule.alias !== rule.target.name);
    const label = `${aliasRule ? `${aliasRule.target.name}>` : ''}${packageInfo.name}@${packageInfo.version}`;
    const pathsWithRawSpecs = getDependencyPaths(packageInfo.dependents ?? [], [{ name: label }]);

    overrides.push({
      name: aliasRule?.target.name ?? packageInfo.name,
      version: packageInfo.version,
      dependencyPaths: pathsWithRawSpecs.map(p => p.map(s => s.name).join(' > ')),
      pathsWithRawSpecs,
      aliasedFrom: aliasRule?.target.name,
      ruleKeys: appliedRules.map(rule => rule.key)
    });
  }

  return overrides;
}

/**
 * Get overrides defined in pnpm-workspace.yaml
 */
function getOverridesSetting(targetDir: string): Record<string, string> {
  const args = 'config get overrides --json';
  const output = runPnpm(targetDir, args).trim();
  // The output for an undefined setting depends on the pnpm version
  if (output === '' || output === 'undefined') {
    return {};
  }
  return parseJson(output, args) ?? {};
}

function runPnpm(targetDir: string, args: string): string {
  try {
    return execSync(`pnpm ${args}`, {
      cwd: path.resolve(targetDir),
      encoding: 'utf8',
      maxBuffer: Infinity,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (error) {
    throw new Error(`Failed to run 'pnpm ${args}': ${error instanceof Error ? error.message : error}`);
  }
}

function parseJson(output: string, args: string) {
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`Failed to parse the output of 'pnpm ${args}': ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Recursively get all dependency paths from the reverse dependency tree
 */
function getDependencyPaths(
  dependents: PnpmWhyDependent[],
  currentPath: Array<{ name: string; rawSpec?: string }>
): Array<Array<{ name: string; rawSpec?: string }>> {
  if (dependents.length === 0) {
    return [currentPath];
  }

  return dependents.flatMap(dependent =>
    getDependencyPaths(dependent.dependents ?? [], [
      ...currentPath,
      { name: `${dependent.name}@${dependent.version}`, rawSpec: dependent.requires }
    ])
  );
}
