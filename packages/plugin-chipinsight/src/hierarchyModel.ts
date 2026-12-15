import type { HierarchyNodeSummary } from '@vplatform/contracts';

export interface HierarchyTreeNodeView {
  readonly module: string;
  readonly instanceName: string;
  readonly hierPath: string;
  readonly file?: string;
  readonly directFindings: number;
  readonly rolledUpFindings: number;
  readonly children: HierarchyTreeNodeView[];
}

function parentHierPathOf(hierPath: string): string | undefined {
  const dot = hierPath.lastIndexOf('.');
  return dot > 0 ? hierPath.slice(0, dot) : undefined;
}

function leafNameOf(hierPath: string, fallback: string): string {
  const dot = hierPath.lastIndexOf('.');
  return dot >= 0 ? hierPath.slice(dot + 1) : fallback;
}

/**
 * Converts flat engine-neutral `HierarchyNodeSummary[]` into a cycle-safe nested tree
 * with both direct and rolled-up active finding counts.
 */
export function buildHierarchyTree(
  nodes: ReadonlyArray<HierarchyNodeSummary>,
  filterText = '',
): HierarchyTreeNodeView[] {
  if (nodes.length === 0) return [];

  const byHierPath = new Map<string, HierarchyNodeSummary>();
  const byModule = new Map<string, HierarchyNodeSummary>();
  for (const n of nodes) {
    byHierPath.set(n.hierPath, n);
    if (!byModule.has(n.module)) {
      byModule.set(n.module, n);
    }
  }

  const childPathsMap = new Map<string, string[]>();
  const referencedAsChild = new Set<string>();

  const registerEdge = (parentPath: string, childPath: string) => {
    if (parentPath === childPath) return;
    let list = childPathsMap.get(parentPath);
    if (!list) {
      list = [];
      childPathsMap.set(parentPath, list);
    }
    if (!list.includes(childPath)) {
      list.push(childPath);
    }
    referencedAsChild.add(childPath);
  };

  // 1. Link explicit dotted parent -> child relationships.
  for (const n of nodes) {
    const parent = parentHierPathOf(n.hierPath);
    if (parent && byHierPath.has(parent)) {
      registerEdge(parent, n.hierPath);
    }
  }

  // 2. Link explicit `children[]` declarations (by qualified path, direct path, or module name).
  for (const n of nodes) {
    for (const ch of n.children) {
      const qualified = `${n.hierPath}.${ch}`;
      if (byHierPath.has(qualified)) {
        registerEdge(n.hierPath, qualified);
      } else if (byHierPath.has(ch)) {
        registerEdge(n.hierPath, ch);
      } else {
        const byMod = byModule.get(ch);
        if (byMod && byMod.hierPath !== n.hierPath) {
          registerEdge(n.hierPath, byMod.hierPath);
        }
      }
    }
  }

  let roots = nodes.filter((n) => !referencedAsChild.has(n.hierPath));
  if (roots.length === 0) {
    // Break pure cycles by selecting shallowest nodes with no dotted parent in the tree.
    const noDottedParent = nodes.filter((n) => {
      const parent = parentHierPathOf(n.hierPath);
      return !parent || !byHierPath.has(parent);
    });
    roots = noDottedParent.length > 0 ? noDottedParent : [nodes[0]!];
  }

  const buildNode = (
    node: HierarchyNodeSummary,
    ancestors: Set<string>,
  ): HierarchyTreeNodeView => {
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(node.hierPath);

    const childViews: HierarchyTreeNodeView[] = [];
    for (const childPath of childPathsMap.get(node.hierPath) ?? []) {
      if (nextAncestors.has(childPath)) continue;
      const childSummary = byHierPath.get(childPath);
      if (childSummary) {
        childViews.push(buildNode(childSummary, nextAncestors));
      }
    }

    childViews.sort((a, b) => {
      if (b.rolledUpFindings !== a.rolledUpFindings) {
        return b.rolledUpFindings - a.rolledUpFindings;
      }
      return a.hierPath.localeCompare(b.hierPath);
    });

    const directFindings = Math.max(0, node.activeFindings);
    const rolledUpFindings =
      directFindings + childViews.reduce((acc, ch) => acc + ch.rolledUpFindings, 0);

    return {
      module: node.module,
      instanceName: node.instanceName ?? leafNameOf(node.hierPath, node.module),
      hierPath: node.hierPath,
      file: node.file,
      directFindings,
      rolledUpFindings,
      children: childViews,
    };
  };

  const built = roots.map((r) => buildNode(r, new Set<string>()));
  built.sort((a, b) => {
    if (b.rolledUpFindings !== a.rolledUpFindings) {
      return b.rolledUpFindings - a.rolledUpFindings;
    }
    return a.hierPath.localeCompare(b.hierPath);
  });

  const needle = filterText.trim().toLowerCase();
  if (!needle) return built;

  const prune = (node: HierarchyTreeNodeView): HierarchyTreeNodeView | null => {
    const selfMatch =
      node.module.toLowerCase().includes(needle) ||
      node.instanceName.toLowerCase().includes(needle) ||
      node.hierPath.toLowerCase().includes(needle);
    const keptChildren = node.children
      .map(prune)
      .filter((c): c is HierarchyTreeNodeView => c !== null);
    if (!selfMatch && keptChildren.length === 0) return null;
    return { ...node, children: selfMatch ? node.children : keptChildren };
  };

  return built.map(prune).filter((n): n is HierarchyTreeNodeView => n !== null);
}
