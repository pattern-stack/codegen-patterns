/**
 * Canonical `messaging`-surface vocabulary (ADR-036 §7; swe-brain ADR-0008 §1;
 * swe-brain ADR-0009 Amendment B §B2).
 *
 * `CanonicalChannel`, `CanonicalMessage`, and `CanonicalReaction` are the
 * vendor-agnostic `T`s a messaging provider adapter reads into — the records that
 * flow through the L1 change-source pipeline (`IChangeSource<Canonical…>` → differ
 * → sink). Every vendor adapter maps its vendor DTO → External (Zod-validated) →
 * these canonical shapes; vendor DTO/External shapes never cross the port boundary
 * (hard rule #4). IDs are vendor-prefixed at the boundary (`slack:C…`,
 * `slack:C…:ts`, `slack:U…`, `slack:Ev…`).
 *
 * Modeled from swe-brain ADR-0008 (MessagingDomain, Slack first), trimmed to the
 * cross-vendor load-bearing core so Teams/Discord (planned vendor #2) map cleanly.
 * Slack-specific encodings (`<@U…>` mentions, `<url>` links, `thread_ts`) are
 * de-encoded in the adapter mapper; only their resolved, generalized forms appear
 * here.
 *
 * `Conversation` is deliberately ABSENT: it is a *derived* grouping produced by
 * the domain segmentation step (ADR-0008 §8), not vendor-sourced — no adapter
 * reads it, so it has no canonical read type and no change source. It lives only
 * as a consumer entity + a domain-service output.
 *
 * Each record is declared as `type` (not `interface`) so it satisfies the
 * orchestrator's `T extends Record<string, unknown>` constraint — interfaces lack
 * the implicit index signature that constraint needs.
 */

/** A reaction on a message — emoji shortname + aggregate count. */
export type MessageReaction = {
  emoji: string;
  count: number;
};

/** A file attached to a message — reference only; binary content is deferred. */
export type MessageFileRef = {
  externalId: string;
  name?: string | null;
  mime?: string | null;
};

/**
 * A messaging container — Slack's "conversation", renamed `Channel` to dodge the
 * overload with the derived `Conversation` grouping (ADR-0008 §1).
 */
export type CanonicalChannel = {
  /** Vendor-prefixed id at the port boundary, e.g. `slack:C…`. */
  externalId: string;
  /**
   * Container kind, vendor-normalized: `public` | `private` | `dm` | `mpim`.
   * v1 ingests `public` + `private` only (ADR-0008 §1).
   */
  kind: string;
  /** Display name; null for DMs. */
  name: string | null;
  topic: string | null;
  purpose: string | null;
  isArchived: boolean;
  /** Externally-hosted shared channel (Slack Connect analog) — flagged, deferred. */
  isExtShared: boolean;
  createdAt: Date | null;
};

/**
 * An atomic, MUTABLE message (ADR-0008 §1). Edits/deletes arrive post-ingest and
 * are absorbed by `integrationUpsert` (dedup on `externalId`). A `deletedAt` says
 * the message was deleted at the source: the adapter's `isDeleted` makes it a
 * delete, and its row is then deleted as the entity says (with `soft_delete` it is
 * kept, marked).
 *
 * `conversationExternalId` is intentionally ABSENT from the canonical read type:
 * conversation membership is assigned by the domain segmentation step, never by
 * the adapter (ADR-0008 §8). The consumer `message` entity carries it as a
 * nullable, segmentation-owned column.
 */
export type CanonicalMessage = {
  /** Vendor-prefixed id, e.g. `slack:C…:ts`. */
  externalId: string;
  /** Parent container (cross-entity join key, not a DB FK — ADR-0004). Vendor-prefixed. */
  channelExternalId: string;
  /** Author's vendor user id, e.g. `slack:U…`. */
  authorExternalId: string;
  /**
   * Author email when resolvable — routed through an `ExactEmailMatch` identity
   * matcher (hard rule #5), not an ad-hoc display-name map. Null for bots /
   * guests / external users without a first-party email.
   */
  authorEmail: string | null;
  /** Message timestamp (the vendor `ts` for Slack). */
  occurredAt: Date;
  /**
   * Native reply-thread link (Slack `thread_ts`, vendor-prefixed). A strong
   * *within*-Conversation signal, NOT a Conversation id (ADR-0008 §1/§8).
   */
  threadExternalId: string | null;
  /** Raw message body; vendor markup preserved. */
  text: string;
  /**
   * Mention target ids decoded from vendor markup (e.g. `<@U…>` → `slack:U…`).
   * De-encoding is the adapter's job; resolution to Person is the domain's.
   */
  mentionExternalIds: string[] | null;
  /** System/bot subtype preserved; the domain owns the signal-vs-noise policy. */
  subtype: string | null;
  reactions: MessageReaction[] | null;
  files: MessageFileRef[] | null;
  /** Edit time when the message was edited post-send (drives upsert). */
  editedAt: Date | null;
  /** When the source says the message was deleted: it counts as deleted there. `null` when it wasn't. */
  deletedAt: Date | null;
  /**
   * The visibility the message was observed at (`public` | `private`) — the
   * consent lattice's runtime currency; any actuator write's target visibility
   * must be ≤ this (RFC-0001 §4; ADR-0008 §7).
   */
  visibility: string;
  /**
   * The actuator's own posts — the echo-loop guard so ingestion skips/marks
   * self-authored messages (ADR-0008 §9).
   */
  isAppAuthored: boolean;
};

/**
 * An append-only reaction delta (swe-brain ADR-0009 Amendment B §B2; reactions
 * ARE interactions per swe-brain ADR-0006). One row per vendor add/remove
 * event; aggregate counts are DERIVED at read (SUM(delta) per (message, emoji))
 * — never stored on the delta. The poll-side aggregate snapshot remains
 * `CanonicalMessage.reactions` (`MessageReaction[]`).
 */
export type CanonicalReaction = {
  /** Vendor-prefixed DELTA identity — the vendor *event* id (e.g. `slack:Ev…`), not an object id: each add/remove is its own immutable fact. */
  externalId: string;
  /** The message the delta concerns (cross-entity join key, not a DB FK), e.g. `slack:C…:ts`. */
  messageExternalId: string;
  /** Parent container, vendor-prefixed, e.g. `slack:C…`. */
  channelExternalId: string;
  /** Emoji shortname as the vendor reports it (e.g. `thumbsup`); vendor vocabulary preserved. */
  emoji: string;
  /** The reacting actor's vendor user id, e.g. `slack:U…`. */
  actorExternalId: string;
  /** Actor email when resolvable (ExactEmailMatch — hard rule #5); null for bots/guests/unresolved. */
  actorEmail: string | null;
  /** +1 (added) or −1 (removed). */
  delta: number;
  /** When the reaction happened (vendor event timestamp). */
  occurredAt: Date;
  /** Observed visibility (`public` | `private`) — the consent lattice's runtime currency. */
  visibility: string;
};
