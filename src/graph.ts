export interface GraphNodeRef {
  readonly id: string;
  readonly inputs: Readonly<Record<string, string>>;
}

export interface CompiledGraph<TNode extends GraphNodeRef> {
  readonly output: string;
  readonly nodesById: ReadonlyMap<string, TNode>;
  readonly fullOrder: readonly TNode[];
  readonly reachableOrder: readonly TNode[];
  readonly reachableIds: ReadonlySet<string>;
}

export const GRAPH_LIMITS = {
  minNodes: 1,
  maxNodes: 32,
} as const;

export const NODE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

export class GraphValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid graph: ${issues.join("; ")}`);
    this.name = "GraphValidationError";
    this.issues = [...issues];
  }
}

export function validateAndSortGraph<TNode extends GraphNodeRef>(
  nodes: readonly TNode[],
  output: unknown,
): CompiledGraph<TNode> {
  const issues: string[] = [];

  if (nodes.length < GRAPH_LIMITS.minNodes || nodes.length > GRAPH_LIMITS.maxNodes) {
    issues.push(
      `nodes count (${nodes.length}) must be between ${GRAPH_LIMITS.minNodes} and ${GRAPH_LIMITS.maxNodes}`,
    );
  }

  const nodesById = new Map<string, TNode>();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (typeof node.id !== "string" || !NODE_ID_RE.test(node.id)) {
      issues.push(
        `nodes[${i}].id (${JSON.stringify(node.id)}) must match /^[A-Za-z][A-Za-z0-9_-]{0,47}$/`,
      );
      continue;
    }
    if (nodesById.has(node.id)) {
      issues.push(`duplicate node id "${node.id}" at nodes[${i}].id`);
      continue;
    }
    nodesById.set(node.id, node);
  }

  if (typeof output !== "string" || !NODE_ID_RE.test(output)) {
    issues.push(`output (${JSON.stringify(output)}) must be a valid node id`);
  } else if (!nodesById.has(output)) {
    issues.push(`output node "${output}" does not exist in nodes`);
  }

  // Validate references (dangling refs and self-loops).
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (!nodesById.has(node.id) || nodesById.get(node.id) !== node) continue;
    const ports = Object.keys(node.inputs).sort();
    for (const port of ports) {
      const targetId = node.inputs[port]!;
      if (targetId === node.id) {
        issues.push(
          `self-loop detected on node "${node.id}" at inputs.${port}`,
        );
      } else if (!nodesById.has(targetId)) {
        issues.push(
          `dangling input reference "${targetId}" on node "${node.id}" at inputs.${port}`,
        );
      }
    }
  }

  // Cycle detection & canonical topological order across ALL nodes (including orphan branches).
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const fullOrder: TNode[] = [];
  const reportedCycles = new Set<string>();

  const sortedIds = Array.from(nodesById.keys()).sort();

  const visit = (id: string): void => {
    const cur = state.get(id) ?? 0;
    if (cur === 2) return;
    if (cur === 1) {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(start), id].join(" -> ");
      if (!reportedCycles.has(cycle)) {
        reportedCycles.add(cycle);
        issues.push(`cycle detected: ${cycle}`);
      }
      return;
    }
    state.set(id, 1);
    stack.push(id);

    const node = nodesById.get(id)!;
    const ports = Object.keys(node.inputs).sort();
    for (const port of ports) {
      const targetId = node.inputs[port]!;
      if (targetId === id || !nodesById.has(targetId)) continue;
      visit(targetId);
    }

    stack.pop();
    state.set(id, 2);
    fullOrder.push(node);
  };

  for (const id of sortedIds) {
    visit(id);
  }

  if (issues.length > 0) {
    throw new GraphValidationError(issues);
  }

  const outputId = output as string;
  const reachableIds = new Set<string>();
  const reachableOrder: TNode[] = [];

  const collectReachable = (id: string): void => {
    if (reachableIds.has(id)) return;
    reachableIds.add(id);
    const node = nodesById.get(id)!;
    const ports = Object.keys(node.inputs).sort();
    for (const port of ports) {
      collectReachable(node.inputs[port]!);
    }
    reachableOrder.push(node);
  };

  collectReachable(outputId);

  return Object.freeze({
    output: outputId,
    nodesById,
    fullOrder: Object.freeze(fullOrder),
    reachableOrder: Object.freeze(reachableOrder),
    reachableIds,
  });
}

export function evaluateGraph<TNode extends GraphNodeRef, TValue>(
  graph: CompiledGraph<TNode>,
  evaluateNode: (node: TNode, inputs: Record<string, TValue>) => TValue,
): TValue {
  const cache = new Map<string, TValue>();

  for (const node of graph.reachableOrder) {
    const resolvedInputs: Record<string, TValue> = {};
    for (const [port, upstreamId] of Object.entries(node.inputs)) {
      resolvedInputs[port] = cache.get(upstreamId)!;
    }
    cache.set(node.id, evaluateNode(node, resolvedInputs));
  }

  return cache.get(graph.output)!;
}
