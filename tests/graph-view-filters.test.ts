/**
 * Legend/filters predicate tests — the pure half of the graph-view filters
 * panel (isNodeVisible); the sigma reducers just consume its verdict.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { edgeTier } from "../components/graph-canvas.ts";
import { displayCostTotals, graphContextIds, graphVisibleIds, isNodeVisible } from "../components/graph-view.tsx";
import { graphFolderVisibleIds, type GraphNode, type SourceOrganization } from "../src/core/index.ts";
import { deriveView } from "../src/core/graph.ts";

const node = {
	name: "Money multiplier",
	statement: "The maximum ratio of broad money a bank can create from each unit of base money.",
};

describe("isNodeVisible (search predicate)", () => {
	it("is visible with an empty query", () => {
		assert.equal(isNodeVisible(node, ""), true);
	});

	it("search matches the statement case-insensitively", () => {
		assert.equal(isNodeVisible(node, "MONEY multiplier"), true);
	});

	it("search matches the statement when the name does not", () => {
		assert.equal(isNodeVisible(node, "MAXIMUM ratio"), true);
		assert.equal(isNodeVisible(node, " velocity"), false);
	});

	it("search matches the name when the statement does not", () => {
		assert.equal(isNodeVisible(node, "money MULTIPLIER"), true);
		assert.equal(isNodeVisible(node, " banking"), false);
	});

	it("whitespace-only query is no filter", () => {
		assert.equal(isNodeVisible(node, "   "), true);
	});


});

it("combined search and folder scope hide every segment if a premise or conclusion is hidden", () => {
	const prop = (id: string, name: string): GraphNode => ({
		id, name, statement: name, aliases: [], createdAt: "now", provenance: [],
	});
	const propositions = [prop("p1", "Physics premise"), prop("p2", "Physics evidence"), prop("c", "Physics outcome")];
	// Only the first premise matches 'premise'; only the conclusion matches 'outcome'.
	const view = deriveView({ nodes: propositions, chains: [{ id: "arg_test", premises: ["p1", "p2"], conclusion: "c", createdAt: "now", provenance: [] }] });
	const organization: SourceOrganization = {
		version: 1, folders: [{ id: "f", name: "Folder", parentId: null, createdAt: "now" }], placements: { chat: { folderId: "f" } },
	};
	const folder = graphFolderVisibleIds({ organization, selected: new Set(["f"]), listed: new Set(["f"]),
		propositionIds: ["p1", "p2", "c"], nodeSources: { p1: ["chat"], p2: ["chat"], c: ["chat"] }, impLinks: view.impLinks });
	const edges = (ids: Set<string>) => view.edges.filter(({ from, to }) => ids.has(from) && ids.has(to));
	for (const [query, visible] of [["premise", "p1"], ["outcome", "c"]] as const) {
		assert.ok(graphVisibleIds(view, query, null).has("arg_test"), "search alone retains its behavior");
		const result = graphVisibleIds(view, query, folder);
		assert.deepEqual([...result], [visible]);
		assert.deepEqual(edges(result), []);
	}
	assert.deepEqual(edges(graphVisibleIds(view, "Physics", folder)), view.edges);
});

it("a folder view keeps chains that cross its boundary: solid inside, faded across, nothing between outsiders", () => {
	const prop = (id: string): GraphNode => ({ id, name: id, statement: id, aliases: [], createdAt: "now", provenance: [] });
	const chain = (id: string, premises: string[], conclusion: string) => ({ id, premises, conclusion, createdAt: "now", provenance: [] });
	const nodes = ["a1", "a2", "a3", "b1", "b2"].map(prop);
	const chains = [
		chain("arg_a_multi", ["a1", "a2"], "a3"), // inside course A
		chain("arg_a_single", ["a3"], "a1"),
		chain("arg_cross_single", ["a2"], "b1"), // crosses A -> B
		chain("arg_cross_multi", ["a3", "b1"], "b2"),
		chain("arg_b_single", ["b1"], "b2"), // between two outsiders
	];
	const view = deriveView({ nodes, chains });
	const organization: SourceOrganization = {
		version: 1,
		folders: ["A", "B"].map((name) => ({ id: name, name, parentId: null, createdAt: "now" })),
		placements: { sa: { folderId: "A" }, sb: { folderId: "B" } },
	};
	const nodeSources = { a1: ["sa"], a2: ["sa"], a3: ["sa"], b1: ["sb"], b2: ["sb"] };
	const snapshot = { ...view, chains };
	const folderVisible = graphFolderVisibleIds({ organization, selected: new Set(["A"]), listed: new Set(["A", "B"]),
		propositionIds: nodes.map((n) => n.id), nodeSources, impLinks: view.impLinks })!;
	const visible = graphVisibleIds(snapshot, "", folderVisible);
	const context = graphContextIds(snapshot, visible, folderVisible, "");
	const tiers = (ctx: ReadonlySet<string> | null) => view.edges.map(({ from, to }) => `${from}>${to}:${edgeTier(from, to, visible, ctx)}`).sort();

	assert.deepEqual([...context!].sort(), ["arg_cross_multi", "b1", "b2"]);
	assert.deepEqual(tiers(context), [
		"a1>arg_a_multi:solid", "a2>arg_a_multi:solid", "arg_a_multi>a3:solid", "a3>a1:solid",
		"a2>b1:faded",
		"a3>arg_cross_multi:faded", "b1>arg_cross_multi:faded", "arg_cross_multi>b2:faded",
		"b1>b2:null",
	].sort());
	assert.equal(tiers(null).filter((edge) => edge.endsWith(":null")).length, 5, "without context every crossing link is hidden, as before");
	assert.equal(graphContextIds(snapshot, visible, null, ""), null, "no folder filter, no context");
	assert.equal(graphContextIds(snapshot, visible, folderVisible, "a1"), null, "a search shows its matches alone");
});

describe("displayCostTotals (naming-free cost fold)", () => {
	const stage = (dollars: number, unpricedRuns = 0) => ({
		runs: dollars > 0 ? 1 : 0,
		dollars,
		unpricedRuns,
		tokens: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			reasoningTokens: 0,
		},
	});
	const costs = {
		stages: {
			extraction: stage(1.25, 1),
			audit: stage(0.75),
			naming: stage(9.99, 2), // dead channel — must never reach the display
		},
	} as const;

	it("sums the live stages only — the dead namer's spend is invisible", () => {
		assert.equal(displayCostTotals(costs).totalDollars, 2);
	});

	it("unpriced counts fold the same two stages", () => {
		assert.equal(displayCostTotals(costs).unpricedRuns, 1);
	});
});
