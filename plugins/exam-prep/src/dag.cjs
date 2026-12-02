'use strict';
// Roadmap DAG: validation, cleaning and ordering.
// Adapted from lukemxlr/learnharness src/core/goals/dag.ts (AGPL-3.0-only).

/** Kahn's topological sort: cycles and dangling prerequisites are reported, never thrown. */
function validateRoadmapDag(nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  const dependents = new Map(nodes.map((n) => [n.id, []]));
  const dangling = [];
  for (const node of nodes) {
    for (const p of new Set(node.prerequisites)) {
      if (p === node.id) {
        inDegree.set(node.id, inDegree.get(node.id) + 1);
        continue;
      }
      if (!ids.has(p)) {
        dangling.push({ nodeId: node.id, missingPrerequisiteId: p });
        continue;
      }
      dependents.get(p).push(node.id);
      inDegree.set(node.id, inDegree.get(node.id) + 1);
    }
  }
  const queue = nodes.filter((n) => inDegree.get(n.id) === 0).map((n) => n.id);
  const ordered = [];
  while (queue.length) {
    const cur = queue.shift();
    ordered.push(cur);
    for (const d of dependents.get(cur) ?? []) {
      const deg = inDegree.get(d) - 1;
      inDegree.set(d, deg);
      if (deg === 0) queue.push(d);
    }
  }
  const done = new Set(ordered);
  const cycleNodeIds = nodes.filter((n) => !done.has(n.id)).map((n) => n.id);
  return { valid: cycleNodeIds.length === 0, cycleNodeIds, orderedNodeIds: ordered, danglingPrerequisites: dangling };
}

/** Drop self/dangling prerequisites and break cycles so a generated or hand-edited roadmap is always acyclic. */
function sanitizeRoadmapNodes(nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  const cleaned = nodes.map((n) => ({ ...n, prerequisites: [...new Set((n.prerequisites ?? []).filter((p) => p !== n.id && ids.has(p)))] }));
  const v = validateRoadmapDag(cleaned);
  if (v.valid) return cleaned;
  const cycle = new Set(v.cycleNodeIds);
  return cleaned.map((n) => (cycle.has(n.id) ? { ...n, prerequisites: n.prerequisites.filter((p) => !cycle.has(p)) } : n));
}

module.exports = { validateRoadmapDag, sanitizeRoadmapNodes };
