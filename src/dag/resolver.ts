export interface DagNode<T = unknown> {
  id: string;
  dependencies: string[];
  data: T;
}

export class DuplicateNodeError extends Error {
  constructor(public readonly nodeId: string) {
    super(`Duplicate node ID "${nodeId}"`);
    this.name = 'DuplicateNodeError';
  }
}

export class CircularDependencyError extends Error {
  constructor(public readonly cycle: string[]) {
    super(`Circular dependency detected: ${cycle.join(' -> ')}`);
    this.name = 'CircularDependencyError';
  }
}

export class MissingDependencyError extends Error {
  constructor(
    public readonly nodeId: string,
    public readonly missingDep: string,
  ) {
    super(`Node "${nodeId}" depends on "${missingDep}" which does not exist`);
    this.name = 'MissingDependencyError';
  }
}

/** Topological sort — returns nodes in dependency order (dependencies first). */
export function topologicalSort<T>(nodes: DagNode<T>[]): DagNode<T>[] {
  const nodeMap = new Map<string, DagNode<T>>();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) throw new DuplicateNodeError(node.id);
    nodeMap.set(node.id, node);
  }

  for (const node of nodes) {
    for (const dep of node.dependencies) {
      if (!nodeMap.has(dep)) {
        throw new MissingDependencyError(node.id, dep);
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: DagNode<T>[] = [];

  const stack: { node: DagNode<T>; next: number }[] = [];
  for (const root of nodes) {
    if (visited.has(root.id)) continue;
    stack.push({ node: root, next: 0 });
    visiting.add(root.id);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const { node } = frame;
      if (frame.next === node.dependencies.length) {
        stack.pop();
        visiting.delete(node.id);
        visited.add(node.id);
        sorted.push(node);
        continue;
      }

      const dep = node.dependencies[frame.next++];
      if (visited.has(dep)) continue;
      if (visiting.has(dep)) {
        const path = stack.map(({ node }) => node.id);
        throw new CircularDependencyError([...path.slice(path.indexOf(dep)), dep]);
      }
      stack.push({ node: nodeMap.get(dep)!, next: 0 });
      visiting.add(dep);
    }
  }

  return sorted;
}
