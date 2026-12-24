/**
 * FR-JOB-6: refuse configurations where data would flow in a circle,
 * e.g. A:main → B:main and B:main → A:main. Each run would trigger the other forever.
 *
 * Nodes are (repository, branch) pairs; every mapping of every enabled job is an edge.
 */
export interface SyncNode {
  repoId: number;
  branch: string;
}
export interface SyncEdge {
  from: SyncNode;
  to: SyncNode;
}

const key = (n: SyncNode) => `${n.repoId}\u0000${n.branch}`;

/** Returns the cycle (as a list of nodes, first node repeated at the end) or null. */
export function findCycle(existing: SyncEdge[], proposed: SyncEdge[]): SyncNode[] | null {
  const adjacency = new Map<string, SyncNode[]>();
  const nodes = new Map<string, SyncNode>();
  for (const e of [...existing, ...proposed]) {
    nodes.set(key(e.from), e.from);
    nodes.set(key(e.to), e.to);
    const list = adjacency.get(key(e.from)) ?? [];
    list.push(e.to);
    adjacency.set(key(e.from), list);
  }

  // Any cycle that didn't exist before must pass through a proposed edge,
  // so only DFS from the proposed edges' targets looking for their source.
  for (const edge of proposed) {
    const path = findPath(adjacency, edge.to, edge.from);
    if (path) return [edge.from, ...path];
  }
  return null;
}

function findPath(adjacency: Map<string, SyncNode[]>, start: SyncNode, goal: SyncNode): SyncNode[] | null {
  const goalKey = key(goal);
  const visited = new Set<string>();
  const stack: { node: SyncNode; path: SyncNode[] }[] = [{ node: start, path: [start] }];
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    const k = key(node);
    if (k === goalKey) return path;
    if (visited.has(k)) continue;
    visited.add(k);
    for (const next of adjacency.get(k) ?? []) stack.push({ node: next, path: [...path, next] });
  }
  return null;
}
