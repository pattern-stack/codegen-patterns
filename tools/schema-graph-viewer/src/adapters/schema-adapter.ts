/**
 * SchemaAdapter — maps DomainGraph types to GraphNodeData/GraphEdgeData.
 *
 * This is the bridge between the codegen analyzer output and the
 * graph component library's semantic types.
 *
 * Mappings:
 *  - ParsedEntity          → GraphNodeData (kind: 'entity')
 *  - Inline belongs_to/has_many → GraphEdgeData (type: 'inline')
 */
import type { GraphNodeData, GraphEdgeData } from '@pattern-stack/graph-components';

// -- Domain types (mirrored from src/analyzer/types.ts for the viewer)
// The viewer receives serialized JSON, so Maps become arrays/objects.

export interface SerializedField {
  name: string;
  type: string;
  required: boolean;
  nullable: boolean;
  unique: boolean;
  index: boolean;
  foreignKey?: { table: string; column: string };
  choices?: string[];
}

export interface SerializedRelationship {
  name: string;
  type: 'belongs_to' | 'has_many' | 'has_one';
  target: string;
  foreignKey: string;
  inverse?: string;
  through?: string;
  resolved: boolean;
}

export interface SerializedQuery {
  by: string[];
  unique?: boolean;
  select?: string[];
  order?: string;
  limit?: boolean;
  via?: string;
}

export interface SerializedEntity {
  name: string;
  plural: string;
  table: string;
  // ADR-031 — pattern:/patterns:/config: replace the legacy `family:` key.
  pattern?: string;
  patterns?: string[];
  patternConfig?: Record<string, unknown>;
  fields: Record<string, SerializedField> | [string, SerializedField][];
  relationships: Record<string, SerializedRelationship> | [string, SerializedRelationship][];
  behaviors: string[];
  queries?: SerializedQuery[];
  sourcePath: string;
}

export interface SerializedRelationshipEdge {
  from: string;
  to: string;
  relationship: SerializedRelationship;
  cardinality: '1:1' | '1:N' | 'N:1';
  bidirectional: boolean;
}

export interface SerializedDomainGraph {
  entities: Record<string, SerializedEntity> | [string, SerializedEntity][];
  edges: SerializedRelationshipEdge[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pascalCase(s: string): string {
  return s
    .split(/[_\-\s]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function toFieldEntries(
  fields: Record<string, SerializedField> | [string, SerializedField][],
): [string, SerializedField][] {
  if (Array.isArray(fields)) return fields;
  return Object.entries(fields);
}

function fieldRole(f: SerializedField): 'pk' | 'fk' | 'required' | 'nullable' {
  if (f.name === 'id') return 'pk';
  if (f.foreignKey) return 'fk';
  if (f.required) return 'required';
  return 'nullable';
}

function isSystemField(name: string): boolean {
  return ['id', 'created_at', 'updated_at', 'deleted_at'].includes(name);
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export function entityToNode(entity: SerializedEntity): GraphNodeData<SerializedEntity> {
  const fieldEntries = toFieldEntries(entity.fields);

  return {
    id: entity.name,
    label: pascalCase(entity.name),
    subtitle: entity.table,
    kind: 'entity',
    group:
      entity.pattern ?? entity.patterns?.[0] ?? 'Base',
    fields: fieldEntries.map(([, f]) => ({
      name: f.name,
      type: f.type,
      role: fieldRole(f),
      system: isSystemField(f.name),
    })),
    behaviors: entity.behaviors,
    fieldCount: fieldEntries.length,
    queryCount: entity.queries?.length ?? 0,
    source: entity,
  };
}

/** Build edges from a serialized DomainGraph: one per relationship the entities declare. */
export function buildEdges(
  graph: SerializedDomainGraph,
): GraphEdgeData[] {
  return graph.edges.map((e) => ({
    id: `inline-${e.from}-${e.relationship.name}-${e.to}`,
    source: e.from,
    target: e.to,
    cardinality: e.cardinality,
    label: e.relationship.name,
    type: 'inline',
    bidirectional: e.bidirectional,
  }));
}

/**
 * Convert a serialized DomainGraph to GraphNodeData[] and GraphEdgeData[].
 * This is the main entry point for the SchemaAdapter.
 */
export function adaptDomainGraph(graph: SerializedDomainGraph): {
  nodes: GraphNodeData[];
  edges: GraphEdgeData[];
} {
  const entities = Array.isArray(graph.entities)
    ? graph.entities
    : Object.entries(graph.entities);

  const nodes: GraphNodeData[] = entities.map(([, entity]) => entityToNode(entity));

  const edges = buildEdges(graph);

  return { nodes, edges };
}
