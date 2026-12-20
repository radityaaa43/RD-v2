// No import cycle among the backend's modules: in a cycle, what a module sees of another depends on which loads first.
// Type-only imports do not count; they are gone at run time.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const src = new URL('../src/', import.meta.url);

function importsOf(file: string) {
  const text = readFileSync(new URL(file, src), 'utf8');
  return [...text.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)from\s+'\.\/([\w./-]+\.ts)'/gm)]
    .filter(([, names]) => !/^\{(\s*type\s[^,}]*,?)+\s*\}\s*$/.test(names!))
    .map(([, , target]) => target!);
}

it('no module of the backend imports itself through others', () => {
  const graph = new Map(readdirSync(src).filter((f) => f.endsWith('.ts')).map((f) => [f, importsOf(f)]));
  expect([...graph.values()].flat().length).toBeGreaterThan(100); // the pattern still reads the imports
  const done = new Set<string>();
  const cycles: string[] = [];
  const visit = (file: string, path: string[]) => {
    if (path.includes(file)) return void cycles.push([...path.slice(path.indexOf(file)), file].join(' -> '));
    if (done.has(file)) return;
    for (const next of graph.get(file) ?? []) visit(next, [...path, file]);
    done.add(file);
  };
  for (const file of graph.keys()) visit(file, []);
  expect(cycles).toEqual([]);
});
