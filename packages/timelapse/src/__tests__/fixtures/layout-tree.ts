/**
 * A synthetic file list shaped like this repository's tree: depth 6, one
 * directory with 129 subdirectories, one with 1,281 files, 300 directories.
 */
export function realisticTree(): string[] {
  const files: string[] = [];
  const add = (dir: string, count: number): void => {
    for (let i = 0; i < count; i++) files.push(`${dir}/f${i}.ts`);
  };
  add('.pan/drafts', 1281); // .pan and .pan/drafts: 2 directories
  add('src', 3);
  add('src/lib', 4);
  for (let i = 0; i < 129; i++) add(`src/lib/m${i}`, 1 + (i % 6)); // src, src/lib and 129 children: 133 so far
  let chain = 'deep';
  for (let depth = 1; depth <= 6; depth++) {
    add(chain, 2 + depth);
    chain += `/d${depth}`;
  } // deep, deep/d1 ... deep/d1/d2/d3/d4/d5 (depth 6): 139
  for (let p = 0; p < 23; p++) {
    add(`packages/p${p}`, 2 + (p % 5));
    const subdirectories = p === 0 ? 5 : 6;
    for (let s = 0; s < subdirectories; s++) add(`packages/p${p}/s${s}`, 1 + ((p + s) % 9));
  } // packages + 23 packages + 137 subdirectories = 161 more: 300
  for (let i = 0; i < 12; i++) files.push(`root${i}.md`);
  return files;
}
