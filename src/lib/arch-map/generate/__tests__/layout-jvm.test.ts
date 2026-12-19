/**
 * PAN-6712 WI-3 and WI-4: Gradle subprojects and Maven modules, against an
 * in-memory file list and reader.
 */
import { describe, expect, it } from 'vitest';

import { detectGradleLayout } from '../layout-jvm.js';
import type { ReadText } from '../types.js';

function repo(contents: Record<string, string>): { files: string[]; readText: ReadText } {
  return {
    files: Object.keys(contents).sort(),
    readText: async (path) => contents[path] ?? null,
  };
}

describe('detectGradleLayout', () => {
  it('reads Groovy includes into dirs and names', async () => {
    const { files, readText } = repo({
      'settings.gradle': "rootProject.name = 'demo'\ninclude ':app', ':lib:core'\n",
      'app/build.gradle': '',
      'lib/core/src/main/java/A.java': 'class A {}',
    });
    const result = await detectGradleLayout(files, readText);
    expect(result.packages).toEqual([
      { dir: 'app', name: 'app', layout: 'gradle' },
      { dir: 'lib/core', name: 'lib:core', layout: 'gradle' },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('reads Kotlin DSL includes and prefers settings.gradle.kts', async () => {
    const { files, readText } = repo({
      'settings.gradle.kts': 'include(":app")\n',
      'settings.gradle': "include ':ignored'\n",
      'app/build.gradle.kts': '',
      'ignored/build.gradle': '',
    });
    const result = await detectGradleLayout(files, readText);
    expect(result.packages).toEqual([{ dir: 'app', name: 'app', layout: 'gradle' }]);
  });

  it('does not read includeFlat or includeBuild', async () => {
    const { files, readText } = repo({
      'settings.gradle': "includeFlat 'sibling'\nincludeBuild('build-logic')\n",
      'sibling/a.txt': '',
      'build-logic/a.txt': '',
    });
    expect((await detectGradleLayout(files, readText)).packages).toEqual([]);
  });

  it('warns for an included dir without tracked files and adds no package', async () => {
    const { files, readText } = repo({
      'settings.gradle': "include ':app', ':ghost'\n",
      'app/build.gradle': '',
    });
    const result = await detectGradleLayout(files, readText);
    expect(result.packages.map((p) => p.dir)).toEqual(['app']);
    expect(result.warnings).toEqual(['gradle lists ghost, which has no tracked files']);
  });

  it('turns project(...) references into dependencies between detected packages', async () => {
    const { files, readText } = repo({
      'settings.gradle': "include ':app', ':lib:core'\n",
      'app/build.gradle': [
        'dependencies {',
        "  implementation project(':lib:core')",
        "  implementation project(path: ':lib:core')",
        "  implementation project(':missing')",
        '}',
      ].join('\n'),
      'lib/core/build.gradle.kts': 'dependencies { implementation(project(":app")) }',
    });
    const result = await detectGradleLayout(files, readText);
    expect(result.dependencies).toEqual([
      { fromDir: 'app', toDir: 'lib/core' },
      { fromDir: 'lib/core', toDir: 'app' },
    ]);
  });

  it('gives no dependency for a project that is not a detected package', async () => {
    const { files, readText } = repo({
      'settings.gradle': "include ':app'\n",
      'app/build.gradle': "implementation project(':missing')\n",
    });
    expect((await detectGradleLayout(files, readText)).dependencies).toEqual([]);
  });

  it('returns an empty result without a settings file', async () => {
    const { files, readText } = repo({ 'app/build.gradle': '' });
    expect(await detectGradleLayout(files, readText)).toEqual({ packages: [], dependencies: [], warnings: [] });
  });
});
