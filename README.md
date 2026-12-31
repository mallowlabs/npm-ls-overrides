# npm-ls-overrides

A tool to analyze package dependencies and detect both used and unused overrides for **npm** and **pnpm**.

## Features

- **Multi-package manager support**: Automatically detects whether to use `npm` or `pnpm` based on lock files.
- **Detect used overrides**: Lists packages that are actually overridden in the dependency tree
- **Detect unused overrides**: Identifies overrides defined in `package.json` but not used in the dependency tree  
- **Show original version specs**: Displays the original version specification (rawSpec) that was overridden, helping identify potential downgrades
- **Tree-style output**: Displays dependency relationships in an easy-to-read tree format
- **Exit code handling**: Returns exit code 1 when unused overrides are found, and 2 when the analysis fails

## Usage

```bash
$ npx --allow-git=root --allow-scripts=github:mallowlabs/npm-ls-overrides github:mallowlabs/npm-ls-overrides [directory]
```

If no directory is specified, the current directory is used.

Since npm 12, fetching packages from git and running their install scripts are disabled by default.
`--allow-git=root` allows fetching this tool from GitHub, and `--allow-scripts` allows its `postinstall` script to build it.

For **npm** projects, install dependencies (e.g. `npm ci`) before running this tool.

### Exit Codes

| Code | Meaning |
| --- | --- |
| 0 | No unused overrides |
| 1 | Unused overrides found |
| 2 | Analysis failed (e.g. `package.json` not found, dependencies not installed, `npm` / `pnpm` command failed) |

### GitHub Actions

```yaml
- uses: actions/checkout@v7
- uses: actions/setup-node@v7
  with:
    node-version: 24
- run: npm ci
- uses: mallowlabs/npm-ls-overrides@v0.1.0
  with:
    directory: . # Optional. Defaults to the current directory
```

The step fails if unused overrides are found or the analysis fails.

For better security, pin the action to the full-length commit SHA of the [release](https://github.com/mallowlabs/npm-ls-overrides/releases).

- The action uses `node`, `npm` and `pnpm` of the job, so set them up and install dependencies before this step. For **pnpm** projects, use the same version of `pnpm` as your project.
- The action installs its own dependencies from the npm registry based on its `package-lock.json`, and builds itself on each run.
- The action doesn't use other actions internally, so it works with the policy that requires actions to be pinned to a full-length commit SHA.

### Where pnpm Overrides Are Read From

| Location | pnpm 10 | pnpm 11 or later |
| --- | --- | --- |
| `overrides` in `pnpm-workspace.yaml` | Read | Read |
| `pnpm.overrides` in `package.json` | Read | Ignored |
| `overrides` in `package.json` | Ignored | Ignored |

Overrides in places that pnpm ignores have no effect, so this tool reports them as unused.

Selectors such as `foo@<1.2.3` and `parent@^1>foo` are supported, with the following limitations:

- The version range of `foo@<1.2.3` is checked against the original version specs, which are only available with pnpm 12 or later and installed dependencies. Otherwise, the range is assumed to match.
- Rules that remove dependencies (`"foo": "-"`) are not checked.

### Package Manager Detection

The tool automatically detects the package manager by looking for lock files in the target directory:
- If `pnpm-lock.yaml` exists, it uses **pnpm**.
- Otherwise, it defaults to **npm**.

### pnpm Version Requirement

For **pnpm** projects, this tool requires `pnpm` version `10.30.0` or later.
This is due to significant changes in the output format of the `pnpm why` command in older versions.
If an older version of `pnpm` is detected, the tool exits with an error (exit code 2).

## Example

### Used Override

```json:package.json
{
  "dependencies": {
    "honkit": "6.0.3"
  },
  "overrides": {
    "send": "0.19.1"
  }
}
```

```bash
$ npx npm-ls-overrides
Found 1 overridden package(s):
send@0.19.1
 - honkit@6.0.3 (^0.17.2)
```

The `(^0.17.2)` shows the original version specification that was overridden. This helps you verify whether you're overriding to an older version that might introduce security or compatibility issues.

### npm Alias Override (npm only)

When using npm aliases, the tool displays them in the format `alias>actual-package@version`:

```json:package.json
{
  "dependencies": {
    "vite": "^6.3.5"
  },
  "overrides": {
    "rollup": "npm:@rollup/wasm-node@^4.22.5"
  }
}
```

```bash
$ npx npm-ls-overrides
Found 1 overridden package(s):
rollup>@rollup/wasm-node@4.42.0
 - vite@6.3.5 (^4.34.9)
```

The `rollup>@rollup/wasm-node@4.42.0` format clearly shows that `rollup` is aliased to `@rollup/wasm-node` package.

### Nested Override (npm only)

Overrides nested under a parent package, version-qualified keys (`foo@^1.0.0`), `"."` keys and `$name` references are supported. Each rule is checked separately, and unused ones are displayed with their parents:

```json:package.json
{
  "dependencies": {
    "express": "4.18.2"
  },
  "overrides": {
    "express": {
      "send": "0.19.1"
    },
    "cookie": {
      "send": "0.19.1"
    }
  }
}
```

```bash
$ npx npm-ls-overrides
Found 1 overridden package(s):
send@0.19.1
 - express@4.18.2 (0.18.0)
 - serve-static@1.15.0 (0.18.0)
    - express@4.18.2 (1.15.0)

⚠️  Found 1 unused override(s):
cookie > send@0.19.1 (not used in dependency tree)
```

### Unused Override

```json:package.json
{
  "dependencies": {
    "honkit": "6.0.3"
  },
  "overrides": {
    "send": "0.19.1",
    "trim": "0.0.3"
  }
}
```

```bash
$ npx npm-ls-overrides
Found 1 overridden package(s):
send@0.19.1
 - honkit@6.0.3 (^0.17.2)

⚠️  Found 1 unused override(s):
trim@0.0.3 (not used in dependency tree)
$ echo $?
1
```

## How it works

1. `npm-ls-overrides` detects the package manager by checking for `pnpm-lock.yaml`.
2. It reads `package.json` (and `pnpm-workspace.yaml` for **pnpm**) to identify defined overrides.
3. It executes the appropriate command to get detailed dependency information:
   - For **npm**: `npm explain <package> --json`
   - For **pnpm**: `pnpm why -r <package> --json`
4. It parses the output to build dependency paths and identify overridden packages.
5. It builds a unified tree structure from all dependency paths to avoid duplicate nodes.
6. It compares used overrides with defined overrides to identify unused ones.
7. Returns exit code 1 if any unused overrides are found, or 2 if the analysis fails.
