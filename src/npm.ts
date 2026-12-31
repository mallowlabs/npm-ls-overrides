import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PackageOverride, PackageJson } from './index';
import { flattenOverrides, OverrideRule } from './overrides';

/**
 * Analyze npm package overrides
 * @param targetDir - The directory containing package.json
 * @param packageJson - The parsed package.json content
 * @returns Array of package overrides
 */
export function analyzeNpmOverrides(targetDir: string, packageJson: PackageJson): PackageOverride[] {
  if (!packageJson.overrides) {
    return [];
  }

  const rules = flattenOverrides(packageJson.overrides);
  const explainPackageNames = new Set<string>();
  const aliasMap = new Map<string, string>(); // Map alias name to actual package name

  for (const rule of rules) {
    if (rule.value.startsWith('npm:')) {
      // Extract actual package name from npm:@scope/package@version syntax
      // Example: "npm:@rollup/wasm-node@^4.22.5" -> "@rollup/wasm-node"
      const npmPart = rule.value.substring(4); // Remove "npm:"
      const atIndex = npmPart.lastIndexOf('@');
      const actualPackageName = atIndex > 0 ? npmPart.substring(0, atIndex) : npmPart;
      explainPackageNames.add(actualPackageName);
      // For npm aliases, map alias name to actual package name
      aliasMap.set(rule.name, actualPackageName); // rollup -> @rollup/wasm-node
    } else {
      explainPackageNames.add(rule.name);
    }
  }

  // Use npm explain to get detailed information about these packages
  const explainOutput = getNpmExplainOutput(targetDir, [...explainPackageNames]);

  // npm explain reports "not found" both for unused packages and when nothing is installed
  if (explainOutput.length === 0 && explainPackageNames.size > 0) {
    assertDependenciesInstalled(targetDir, packageJson);
  }

  // Parse the output to find actually overridden packages
  const appliedRules = rules.filter(rule =>
    explainOutput.some(packageInfo => isRuleApplied(rule, packageInfo, packageJson))
  );
  return parseExplainOutput(explainOutput, aliasMap).map(override => ({
    ...override,
    ruleKeys: appliedRules.filter(rule => rule.name === override.name).map(rule => rule.key)
  }));
}

/**
 * Check if an override rule is applied to the package
 */
export function isRuleApplied(rule: OverrideRule, packageInfo: NpmExplainPackage, packageJson: PackageJson): boolean {
  if (packageInfo.name !== rule.name) {
    return false;
  }

  const specs = resolveSpecs(rule.value, packageJson);
  return (packageInfo.dependents ?? []).some(dependent =>
    // npm explain sets the value of the applied rule to spec
    (dependent.overridden || packageInfo.overridden) &&
    specs.includes(dependent.spec) &&
    hasParents(dependent, rule.parents)
  );
}

/**
 * Get the possible specs of an override value, resolving "$name" references to direct dependencies
 */
function resolveSpecs(value: string, packageJson: PackageJson): string[] {
  if (!value.startsWith('$')) {
    return [value];
  }
  const name = value.substring(1);
  return [
    packageJson.devDependencies,
    packageJson.optionalDependencies,
    packageJson.dependencies,
    packageJson.peerDependencies
  ].flatMap(dependencies => dependencies?.[name] ?? []);
}

/**
 * Check if the dependent is under all the parents, which don't have to be direct dependents
 * @param parents - Package names from outermost to innermost
 */
function hasParents(dependent: NpmExplainDependent, parents: string[]): boolean {
  if (parents.length === 0) {
    return true;
  }
  const from = dependent.from;
  if (!from) {
    return false;
  }

  const rest = from.name === parents[parents.length - 1] ? parents.slice(0, -1) : parents;
  if (rest.length === 0) {
    return true;
  }
  // npm explain omits the details of circular dependencies.
  // Assume that the parents exist to avoid reporting a used override as unused.
  if (from.name && !from.dependents) {
    return true;
  }
  return (from.dependents ?? []).some(next => hasParents(next, rest));
}

/**
 * Throw if the project has dependencies but they are not installed
 */
function assertDependenciesInstalled(targetDir: string, packageJson: PackageJson): void {
  const hasDependencies =
    Object.keys({ ...packageJson.dependencies, ...packageJson.devDependencies }).length > 0 ||
    packageJson.workspaces !== undefined;
  if (!hasDependencies) {
    return;
  }

  // Ask npm for the location because workspace members share the root node_modules
  const nodeModules = execSync('npm root', {
    cwd: path.resolve(targetDir),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
  if (!fs.existsSync(nodeModules)) {
    throw new Error(`Dependencies are not installed (${nodeModules} not found). Run 'npm ci' or 'npm install' first.`);
  }
}

export interface NpmExplainDependent {
  type: string;
  name: string;
  spec: string;
  rawSpec?: string;
  overridden?: boolean;
  from?: {
    name?: string;
    version?: string;
    location: string;
    isWorkspace?: boolean;
    dependents?: NpmExplainDependent[];
  };
}

export interface NpmExplainPackage {
  name: string;
  version: string;
  location: string;
  isWorkspace: boolean;
  dependents: NpmExplainDependent[];
  dev: boolean;
  optional: boolean;
  devOptional: boolean;
  peer: boolean;
  bundled: boolean;
  overridden?: boolean;
}

export interface NpmExplainOutput extends Array<NpmExplainPackage> {}

/**
 * Execute npm explain for specified packages and return the output
 * @param targetDir - The directory to execute npm explain in
 * @param packageNames - Array of package names to explain
 * @returns The JSON output from npm explain command, or an empty array if no package is found
 * @throws If npm explain fails for any other reason
 */
export function getNpmExplainOutput(targetDir: string, packageNames: string[]): NpmExplainOutput {
  if (packageNames.length === 0) {
    return [];
  }

  const command = `npm explain ${packageNames.join(' ')} --json`;

  try {
    const output = execSync(command, {
      cwd: path.resolve(targetDir),
      encoding: 'utf8',
      maxBuffer: Infinity,
      // Capture stderr separately to avoid warnings being mixed with JSON output
      stdio: ['pipe', 'pipe', 'pipe']
    });

    return JSON.parse(output);
  } catch (error) {
    // npm explain exits with non-zero status when none of the packages are in the tree
    if (isNoDependenciesFound((error as { stdout?: string }).stdout)) {
      return [];
    }
    throw new Error(`Failed to run '${command}': ${error instanceof Error ? error.message : error}`);
  }
}

function isNoDependenciesFound(stdout?: string): boolean {
  try {
    const summary = JSON.parse(stdout ?? '')?.error?.summary;
    return typeof summary === 'string' && summary.startsWith('No dependencies found matching');
  } catch {
    return false;
  }
}

/**
 * Parse npm explain output to find overridden packages
 * @param explainOutput - The output from npm explain command
 * @param aliasMap - Map of alias names to actual package names
 * @returns Array of package overrides
 */
export function parseExplainOutput(explainOutput: NpmExplainOutput, aliasMap?: Map<string, string>): PackageOverride[] {
  const overrides: PackageOverride[] = [];

  for (const packageInfo of explainOutput) {
    const isOverridden = packageInfo.overridden === true ||
      packageInfo.dependents?.some(d => d.overridden === true);
    if (isOverridden) {
      // Check if this package is aliased (npm explain returns alias name in packageInfo.name)
      const actualPackageName = aliasMap?.get(packageInfo.name);

      // Build all dependency paths from the dependents information
      const { dependencyPaths, pathsWithRawSpecs } = buildAllDependencyPathsWithRawSpecs(
        packageInfo,
        actualPackageName ? { aliasName: packageInfo.name, actualName: actualPackageName } : undefined
      );

      const override: PackageOverride = {
        name: packageInfo.name,
        version: packageInfo.version,
        dependencyPaths,
        pathsWithRawSpecs,
        aliasedFrom: actualPackageName ? packageInfo.name : undefined
      };

      overrides.push(override);
    }
  }

  return overrides;
}

/**
 * Build all dependency paths with rawSpec information from npm explain package info
 * @param packageInfo - Package information from npm explain
 * @param aliasInfo - Alias information if this is an npm alias
 * @returns Object containing dependency paths and paths with rawSpec information
 */
function buildAllDependencyPathsWithRawSpecs(packageInfo: NpmExplainPackage, aliasInfo?: { aliasName: string; actualName: string }): { dependencyPaths: string[], pathsWithRawSpecs: Array<Array<{ name: string; rawSpec?: string }>> } {
  const paths: string[] = [];
  const pathsWithRawSpecs: Array<Array<{ name: string; rawSpec?: string }>> = [];

  // Add the overridden package as the root - use alias format if aliased
  const rootPackage = aliasInfo
    ? `${aliasInfo.aliasName}>${aliasInfo.actualName}@${packageInfo.version}`
    : `${packageInfo.name}@${packageInfo.version}`;

  if (!packageInfo.dependents || packageInfo.dependents.length === 0) {
    // No dependents, return just the package itself
    return {
      dependencyPaths: [rootPackage],
      pathsWithRawSpecs: [[{ name: rootPackage }]] // Root has no rawSpec
    };
  }

  // Recursively build paths for each dependent
  for (const dependent of packageInfo.dependents) {
    const subPaths = buildDependentPathsWithRawSpecChain(dependent, []);
    for (const pathWithSpecs of subPaths) {
      // Create the full path: overridden package > dependent path
      const fullPathWithSpecs = [{ name: rootPackage }, ...pathWithSpecs];
      const fullPath = fullPathWithSpecs.map(segment => segment.name).join(' > ');
      paths.push(fullPath);
      pathsWithRawSpecs.push(fullPathWithSpecs);
    }
  }

  return { dependencyPaths: paths, pathsWithRawSpecs };
}

/**
 * Recursively build dependency paths with rawSpec chain from dependents
 * @param dependent - The dependent information
 * @param currentPath - Current path being built with rawSpec information
 * @returns Array of dependency paths with rawSpec information
 */
function buildDependentPathsWithRawSpecChain(dependent: NpmExplainDependent, currentPath: Array<{ name: string; rawSpec?: string }>): Array<Array<{ name: string; rawSpec?: string }>> {
  const results: Array<Array<{ name: string; rawSpec?: string }>> = [];

  if (dependent.from && dependent.from.name) {
    const packageName = `${dependent.from.name}@${dependent.from.version || 'unknown'}`;
    // The rawSpec for this node is the spec of how the parent depends on this package
    const rawSpec = dependent.rawSpec || dependent.spec || '';
    const newSegment = { name: packageName, rawSpec: rawSpec || undefined };
    const newPath = [...currentPath, newSegment];

    if (dependent.from.dependents && dependent.from.dependents.length > 0) {
      // Continue recursively for nested dependents
      for (const nestedDependent of dependent.from.dependents) {
        const nestedResults = buildDependentPathsWithRawSpecChain(nestedDependent, newPath);
        results.push(...nestedResults);
      }
    } else {
      // This is a leaf node, add the path
      results.push(newPath);
    }
  } else {
    // No from info, this might be a root dependency
    if (currentPath.length > 0) {
      results.push(currentPath);
    }
  }

  return results;
}
