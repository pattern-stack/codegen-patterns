/**
 * dbt-style selectors for the canvas filter box (STUDIO-5).
 *
 * The box holds tokens separated by whitespace or commas; what is shown is
 * the UNION of what each token selects (`a+, b+` is `a+ b+`; unlike dbt, where
 * a comma is an intersection).
 *
 *   name        no `+`: today's text filter — the component library's own
 *               `matchesGraphQuery`, the predicate `useGraphFilter` applies
 *   name+       the entity and what depends on it (its children, transitively)
 *   +name       the entity and what it depends on (its parents, transitively)
 *   +name+      both
 *   name+N      N hops of children; `N+name` N hops of parents; `2+name+3` both
 *
 * A bare `+` is unlimited; a number limits the hops and is 1 or more. A token
 * with a `+` names exactly one entity (its id or its label, ignoring case); a
 * name that matches nothing, and a token the grammar cannot read (`++a`,
 * `a+b`, `0+a`, `+`), select nothing and each produce a message the box shows.
 *
 * **Direction.** Every line has a `parent` and a `child` end, set by the
 * adapter (the same two the tree layout reads): the child depends on the
 * parent. A `belongs_to` — and a role, which is one underneath — puts the FK
 * holder at the child end and the referenced entity at the parent end; an
 * `inherits` puts the child entity under its base; an unpaired `has_many` /
 * `has_one` is oriented by its foreign key the same way. Hops follow every
 * line — spine, secondary, `inherits`, role — never only the spine.
 *
 * **Links.** A link (PART-3) is an entity whose natural key is a pair of its
 * keys, and those two are its ends: `linkEnds`, derived by the generator
 * (`linkEndsOf`), never guessed here. Crossing it from one end to the other is ONE hop, in either
 * direction (a many-to-many has no dependent end), and the link is shown with
 * the far end. A link can hold more than that: a walk down goes on from it to
 * what depends on it, a hop further, and any other key it holds is an ordinary
 * line, never crossed. Selecting the link by name walks its own lines like any
 * node (`+link` = it and what it depends on).
 *
 * Pure: no React, no DOM — its one import is the library's pure text
 * predicate. Unit-tested in `../__tests__/selector.test.ts`.
 */

import { matchesGraphQuery, type GraphQueryTarget } from '@pattern-stack/graph-components';

/** Unlimited hops — a bare `+`. */
export const UNLIMITED = Number.POSITIVE_INFINITY;

export type SelectorToken =
  /** No `+`: the plain text filter. */
  | { kind: 'text'; raw: string }
  /** `up` hops of parents, `down` hops of children; 0 = that side was not asked for. */
  | { kind: 'select'; raw: string; name: string; up: number; down: number }
  | { kind: 'malformed'; raw: string; reason: string };

/** `[N]+` name `+[N]` — each side optional, a side's digits optional. */
const SELECTOR = /^(?:(\d*)\+)?([^+]+?)(?:\+(\d*))?$/;

function depthOf(side: string | undefined): number {
  if (side == null) return 0;
  if (side === '') return UNLIMITED;
  return Number(side);
}

export function parseToken(raw: string): SelectorToken {
  if (!raw.includes('+')) return { kind: 'text', raw };
  const m = SELECTOR.exec(raw);
  if (m == null || (m[1] == null && m[3] == null)) {
    return { kind: 'malformed', raw, reason: 'is not a selector — write name+, +name, 2+name+3' };
  }
  const up = depthOf(m[1]);
  const down = depthOf(m[3]);
  if ((m[1] != null && up === 0) || (m[3] != null && down === 0)) {
    return { kind: 'malformed', raw, reason: 'has a depth of 0 — a depth is 1 or more, or a bare + for all' };
  }
  return { kind: 'select', raw, name: m[2]!, up, down };
}

/**
 * The box's text as tokens. Whitespace and commas both separate, so
 * `a+, b+` is `a+ b+`; a comma is never part of a token, and empty input is no
 * tokens. (dbt reads a comma as an intersection; here it is a union.)
 */
export function parseSelector(input: string): SelectorToken[] {
  return input
    .split(/[\s,]+/)
    .filter((t) => t !== '')
    .map(parseToken);
}

/** The selector a double-clicked card sets: one hop each way. */
export function focusSelector(name: string): string {
  return `1+${name}+1`;
}

/** What the selector needs of a node — `GraphNodeData` satisfies it. */
export interface SelectorNode extends GraphQueryTarget {
  id: string;
  /** A link's two ends (`GraphNodeData.linkEnds`); absent on any other node. */
  linkEnds?: readonly [string, string];
}

/** What the selector needs of a line — `StudioEdgeData` satisfies it. */
export interface SelectorEdge {
  parent: string;
  child: string;
}

export interface SelectorMessage {
  token: string;
  text: string;
}

export interface SelectorResult {
  /** The node ids shown; `null` when the box is empty — nothing is filtered. */
  ids: Set<string> | null;
  messages: SelectorMessage[];
}

/** The node a selector token names: its id exactly, else its id or label ignoring case. */
function resolveName(name: string, nodes: readonly SelectorNode[]): SelectorNode | undefined {
  const exact = nodes.find((n) => n.id === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return nodes.find((n) => n.id.toLowerCase() === lower || n.label.toLowerCase() === lower);
}

type Direction = 'up' | 'down';

/** Adjacency over every line, both ways, plus each link's two ends. */
function indexGraph(nodes: readonly SelectorNode[], edges: readonly SelectorEdge[]) {
  const present = new Set(nodes.map((n) => n.id));
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) => {
    const set = map.get(key) ?? new Set<string>();
    set.add(value);
    map.set(key, set);
  };
  for (const e of edges) {
    if (e.parent === e.child || !present.has(e.parent) || !present.has(e.child)) continue;
    add(parents, e.child, e.parent);
    add(children, e.parent, e.child);
  }
  const links = new Map(nodes.flatMap((n) => (n.linkEnds ? [[n.id, n.linkEnds] as const] : [])));
  return { parents, children, links };
}

type GraphIndex = ReturnType<typeof indexGraph>;

/** One hop from `id`: the nodes reached, and the links crossed to reach them. */
function hop(index: GraphIndex, id: string, direction: Direction): { reached: string[]; crossed: string[] } {
  const own = (direction === 'up' ? index.parents : index.children).get(id) ?? new Set<string>();
  // Every link that has `id` as an end is below it; it is crossed both ways.
  const crossed = [...(index.children.get(id) ?? [])].filter((n) => index.links.get(n)?.includes(id));
  const far = crossed.flatMap((link) => index.links.get(link)!.filter((end) => end !== id));
  return { reached: [...[...own].filter((n) => !crossed.includes(n)), ...far], crossed };
}

/** Breadth-first from `start`, at most `depth` hops in one direction. */
function walk(index: GraphIndex, start: string, direction: Direction, depth: number, into: Set<string>): void {
  const seen = new Set<string>([start]);
  let frontier = [start];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      const { reached, crossed } = hop(index, id, direction);
      for (const link of crossed) into.add(link);
      // What depends on a link is a hop below it; its own parents are not walked from it, in either direction.
      for (const n of direction === 'down' ? [...reached, ...crossed] : reached) {
        if (seen.has(n)) continue;
        seen.add(n);
        into.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
}

/** What the box's text shows: the union of its tokens, and a message per token that selected nothing it could. */
export function applySelector(
  input: string,
  nodes: readonly SelectorNode[],
  edges: readonly SelectorEdge[],
): SelectorResult {
  const tokens = parseSelector(input);
  if (tokens.length === 0) return { ids: null, messages: [] };

  const ids = new Set<string>();
  const messages: SelectorMessage[] = [];
  let index: GraphIndex | null = null;

  for (const token of tokens) {
    if (token.kind === 'text') {
      for (const n of nodes) if (matchesGraphQuery(n, token.raw)) ids.add(n.id);
      continue;
    }
    if (token.kind === 'malformed') {
      messages.push({ token: token.raw, text: `${token.raw} ${token.reason}` });
      continue;
    }
    const node = resolveName(token.name, nodes);
    if (node == null) {
      messages.push({ token: token.raw, text: `No entity named ${token.name}` });
      continue;
    }
    index ??= indexGraph(nodes, edges);
    ids.add(node.id);
    walk(index, node.id, 'up', token.up, ids);
    walk(index, node.id, 'down', token.down, ids);
  }

  return { ids, messages };
}
