/**
 * Serialization helpers for DomainGraph.
 *
 * DomainGraph uses Map<string, T> for entities, fields, and relationships.
 * JSON.stringify doesn't serialize Maps, so we convert them to Records first.
 *
 * This module is intended to be imported by the CLI command, not the viewer.
 * It's co-located here because it produces the SerializedDomainGraph type
 * that the SchemaAdapter consumes.
 */
import type { SerializedDomainGraph, SerializedEntity, SerializedField } from './schema-adapter';

interface DomainGraphLike {
  entities: Map<string, EntityLike>;
  edges: EdgeLike[];
}

interface EntityLike {
  name: string;
  plural: string;
  table: string;
  pattern?: string;
  patterns?: string[];
  patternConfig?: Record<string, unknown>;
  fields: Map<string, FieldLike>;
  relationships: Map<string, RelLike>;
  behaviors: string[];
  queries?: QueryLike[];
  sourcePath: string;
}

interface FieldLike {
  name: string;
  type: string;
  required: boolean;
  nullable: boolean;
  unique: boolean;
  index: boolean;
  foreignKey?: { table: string; column: string };
  choices?: string[];
}

interface RelLike {
  name: string;
  type: 'belongs_to' | 'has_many' | 'has_one';
  target: string;
  foreignKey: string;
  inverse?: string;
  through?: string;
  resolved: boolean;
}

interface QueryLike {
  by: string[];
  unique?: boolean;
  select?: string[];
  order?: string;
  limit?: boolean;
  via?: string;
}

interface EdgeLike {
  from: string;
  to: string;
  relationship: RelLike;
  cardinality: '1:1' | '1:N' | 'N:1';
  bidirectional: boolean;
}

function serializeFields(fields: Map<string, FieldLike>): Record<string, SerializedField> {
  const result: Record<string, SerializedField> = {};
  for (const [key, f] of fields) {
    result[key] = {
      name: f.name,
      type: f.type,
      required: f.required,
      nullable: f.nullable,
      unique: f.unique,
      index: f.index,
      foreignKey: f.foreignKey,
      choices: f.choices,
    };
  }
  return result;
}

export function serializeDomainGraph(graph: DomainGraphLike): SerializedDomainGraph {
  const entities: Record<string, SerializedEntity> = {};
  for (const [key, entity] of graph.entities) {
    const rels: Record<string, RelLike> = {};
    for (const [rk, rv] of entity.relationships) {
      rels[rk] = rv;
    }
    entities[key] = {
      name: entity.name,
      plural: entity.plural,
      table: entity.table,
      pattern: entity.pattern,
      patterns: entity.patterns,
      patternConfig: entity.patternConfig,
      fields: serializeFields(entity.fields),
      relationships: rels,
      behaviors: entity.behaviors,
      queries: entity.queries,
      sourcePath: entity.sourcePath,
    };
  }

  return {
    entities,
    edges: graph.edges.map((e) => ({
      from: e.from,
      to: e.to,
      relationship: e.relationship,
      cardinality: e.cardinality,
      bidirectional: e.bidirectional,
    })),
  };
}
