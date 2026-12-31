export type OverrideValue = string | { [key: string]: OverrideValue };

export interface OverrideRule {
  key: string; // Human-readable identifier (e.g., "express > send@^0.18.0")
  name: string; // Name of the package to be overridden, without version spec
  value: string;
  parents: string[]; // Names of the enclosing packages, from outermost to innermost
}

/**
 * Flatten nested overrides into a list of rules
 * @param overrides - The overrides field of package.json
 * @returns Array of rules, one for each overridden version
 */
export function flattenOverrides(overrides: Record<string, OverrideValue> = {}): OverrideRule[] {
  const rules: OverrideRule[] = [];

  const visit = (entries: Record<string, OverrideValue>, parentKeys: string[]) => {
    for (const [key, value] of Object.entries(entries)) {
      // "." refers to the enclosing package itself
      const keys = key === '.' ? parentKeys : [...parentKeys, key];
      if (typeof value === 'string') {
        const names = keys.map(stripVersionSpec);
        rules.push({
          key: keys.join(' > '),
          name: names[names.length - 1],
          value,
          parents: names.slice(0, -1)
        });
      } else {
        visit(value, keys);
      }
    }
  };
  visit(overrides, []);

  return rules;
}

/**
 * Remove the version spec from an override key (e.g., "@scope/foo@^1.0.0" -> "@scope/foo")
 */
function stripVersionSpec(key: string): string {
  const atIndex = key.indexOf('@', 1);
  return atIndex > 0 ? key.substring(0, atIndex) : key;
}
