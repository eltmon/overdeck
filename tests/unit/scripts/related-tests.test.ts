import { describe, expect, it } from 'vitest';
import { selectRelatedTests } from '../../../scripts/lib/related-tests.mjs';

const graphOf = (tests: string[], graph: Record<string, string[]>) => ({ graph, tests });

describe('selectRelatedTests (PAN-7337)', () => {
  it("orders a changed file's own test first, then a leaf module's only test, then a shared module's tests", () => {
    const sharedUsers = ['tests/s1.test.ts', 'tests/s2.test.ts', 'tests/s3.test.ts'];
    const { selected } = selectRelatedTests({
      ...graphOf(['tests/leaf-user.test.ts', ...sharedUsers, 'tests/shared.test.ts'], {
        'tests/leaf-user.test.ts': ['src/leaf.ts'],
        'tests/s1.test.ts': ['src/shared.ts'],
        'tests/s2.test.ts': ['src/shared.ts'],
        'tests/s3.test.ts': ['src/shared.ts'],
        'tests/shared.test.ts': ['src/shared.ts'],
      }),
      changed: ['src/leaf.ts', 'src/shared.ts'],
      limit: 100,
    });
    expect(selected).toEqual(['tests/shared.test.ts', 'tests/leaf-user.test.ts', ...sharedUsers]);
  });

  it('returns every changed test file and nothing else when more tests changed than the limit', () => {
    const changedTests = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'];
    const result = selectRelatedTests({
      ...graphOf([...changedTests, 'tests/source.test.ts'], {
        'tests/a.test.ts': [],
        'tests/b.test.ts': [],
        'tests/c.test.ts': [],
        'tests/source.test.ts': ['src/source.ts'],
      }),
      changed: [...changedTests].reverse().concat('src/source.ts'),
      limit: 2,
    });
    expect(result.selected).toEqual(changedTests);
    expect(result.changedTests).toBe(3);
    expect(result.related).toBe(4);
  });

  it("selects the changed file's own test although 200 other tests import the file too", () => {
    const others = Array.from({ length: 200 }, (_, index) => `tests/other-${String(index).padStart(3, '0')}.test.ts`);
    const tests = [...others, 'tests/widget.test.ts'];
    const { selected } = selectRelatedTests({
      ...graphOf(tests, Object.fromEntries(tests.map((test) => [test, ['src/widget.ts']]))),
      changed: ['src/widget.ts'],
      limit: 100,
    });
    expect(selected).toHaveLength(100);
    expect(selected[0]).toBe('tests/widget.test.ts');
  });

  it('leaves out a test that reaches no changed file', () => {
    const { selected, related } = selectRelatedTests({
      ...graphOf(['tests/a.test.ts', 'tests/c.test.ts'], {
        'tests/a.test.ts': ['src/b.ts'],
        'src/b.ts': ['src/a.ts'],
        'tests/c.test.ts': ['src/c.ts'],
      }),
      changed: ['src/a.ts'],
      limit: 100,
    });
    expect(selected).toEqual(['tests/a.test.ts']);
    expect(related).toBe(1);
  });

  it('ends on an import cycle', () => {
    const { selected } = selectRelatedTests({
      ...graphOf(['tests/a.test.ts'], {
        'tests/a.test.ts': ['src/a.ts'],
        'src/a.ts': ['src/b.ts'],
        'src/b.ts': ['src/a.ts'],
      }),
      changed: ['src/b.ts'],
      limit: 100,
    });
    expect(selected).toEqual(['tests/a.test.ts']);
  });
});
