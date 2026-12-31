import { execSync } from 'child_process';
import * as path from 'path';
import { PackageOverride, PackageJson } from './index';

interface PnpmWhyDependent {
  name: string;
  version: string;
  depField?: string; // e.g., "dependencies", "devDependencies"
  dependents?: PnpmWhyDependent[]; // For reverse tree
}

interface PnpmWhyPackageOutput {
  name: string;
  version: string;
  path: string;
  dependents?: PnpmWhyDependent[]; // The reverse dependency tree
}

/**
 * Analyze pnpm package overrides
 * @param targetDir - The directory containing package.json
 * @param packageJson - The parsed package.json content
 * @returns Array of package overrides
 * @throws If pnpm why fails or its output format is not supported
 */
export function analyzePnpmOverrides(targetDir: string, packageJson: PackageJson): PackageOverride[] {
  const combinedOverrides = {
    ...packageJson.overrides,
    ...packageJson.pnpm?.overrides,
  };

  const packageNames = Object.keys(combinedOverrides);
  if (packageNames.length === 0) {
    return [];
  }

  // pnpm why <pkg> --json
  const command = `pnpm why ${packageNames.join(' ')} --json`;
  let pnpmWhyOutputs: PnpmWhyPackageOutput[];

  try {
    const output = execSync(command, {
      cwd: path.resolve(targetDir),
      encoding: 'utf8',
      maxBuffer: Infinity,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    pnpmWhyOutputs = JSON.parse(output);
  } catch (error) {
    throw new Error(`Failed to run '${command}': ${error instanceof Error ? error.message : error}`);
  }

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

  for (const packageName of packageNames) {
    const targetVersion = combinedOverrides[packageName as keyof typeof combinedOverrides];
    const pathsWithRawSpecs: Array<Array<{ name: string; rawSpec?: string }>> = [];

    for (const pnpmWhyOutput of pnpmWhyOutputs) {
      if (pnpmWhyOutput.name === packageName) {
        // Reconstruct paths from the reverse dependency tree
        // The root of the reverse tree is the package itself, its dependents are its parents
        const reversePaths = getReverseDependencyPaths(pnpmWhyOutput.dependents || [], [{ name: `${pnpmWhyOutput.name}@${pnpmWhyOutput.version}` }]);
        pathsWithRawSpecs.push(...reversePaths);
      }
    }

    if (pathsWithRawSpecs.length > 0) {
      // In pnpm, we'll assume it's overridden if it appears in the tree
      // and is listed in the overrides field of package.json.
      // We take the version of the first occurrence found.
      const actualVersion = pnpmWhyOutputs.find(pkg => pkg.name === packageName)?.version || String(targetVersion);

      overrides.push({
        name: packageName,
        version: actualVersion,
        dependencyPaths: pathsWithRawSpecs.map(p => p.map(s => s.name).join(' > ')),
        pathsWithRawSpecs: pathsWithRawSpecs
      });
    }
  }

  return overrides;
}

/**
 * Recursively get all dependency paths from the reverse dependency tree
 */
function getReverseDependencyPaths(
  dependents: PnpmWhyDependent[],
  currentPath: Array<{ name: string; rawSpec?: string }>,
  results: Array<Array<{ name: string; rawSpec?: string }>> = []
): Array<Array<{ name: string; rawSpec?: string }>> {
  if (dependents.length === 0) {
    results.push(currentPath.reverse()); // Reverse to get root -> target order
    return results;
  }

  for (const dependent of dependents) {
    const newSegment = { name: `${dependent.name}@${dependent.version}`, rawSpec: undefined }; // pnpm why doesn't provide rawSpec for dependents directly
    const newPath = [...currentPath, newSegment];
    getReverseDependencyPaths(dependent.dependents || [], newPath, results);
  }
  return results;
}
