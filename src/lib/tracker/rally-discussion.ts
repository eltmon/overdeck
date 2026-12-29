/**
 * Rally discussions by artifact ref (PAN-6509 WI-2, FR-1, FR-2).
 *
 * The Rally delegation service reads new discussion posts, pins the artifact a post belongs to,
 * checks that the artifact sits in the bound Rally project, checks that Rally sets a post's author
 * itself, and writes replies. Every reply goes to a stored artifact ref, never to a FormattedID
 * lookup, because a FormattedID query on `artifact` matches on the number only.
 *
 * Queries (Rally WSAPI v2.0). Every query passes the workspace except `typedefinition` and its
 * attributes, which belong to the subscription:
 * - `listPosts`: `conversationpost` with `(CreationDate > "<ISO>")`, ordered `CreationDate,ObjectID`,
 *   200 per page.
 * - `resolveArtifact`: the ref's type by `(ObjectID = <oid>)`, then `artifact` by FormattedID,
 *   filtered exactly. Both must name the same single object; a deleted artifact is in the recycle
 *   bin, is no longer returned, and so is `not_found`.
 * - `projectWithin`: `project` by ObjectID, following `Parent` at most 20 times.
 * - `authorIsServerSet`: the `ConversationPost` type definition, then its `Attributes`. Only a
 *   `User` attribute with `ReadOnly === true` proves that a client cannot set a post's author.
 * - `currentUser`: `GET /user`, which answers the user of the API key.
 * - `addPost`: create `conversationpost` with `Artifact` and `Text`.
 *
 * Post text is third-party content: it is returned as plain text and never logged here.
 */

import { Effect } from 'effect';

import { TrackerError } from '../errors.js';
import type { TrackerAuthError } from './interface.js';
import type { RallyRestApi } from './rally-api.js';
import { exactFormattedIdRows, rallyObjectId, rallyPlainText, rallyRefPath } from './rally-artifact.js';

export const RALLY_POST_PAGE_SIZE = 200;
export const RALLY_PROJECT_MAX_DEPTH = 20;

export interface RallyArtifact {
  /** Rally's permanent number for the artifact. */
  readonly objectId: string;
  /** The visible id, for example `US100`. */
  readonly formattedId: string;
  /** The artifact ref path, for example `/hierarchicalrequirement/123`. */
  readonly ref: string;
  /** ObjectID of the artifact's Rally project. */
  readonly projectId: string;
  readonly url: string;
}

export type RallyArtifactResolution =
  | { readonly ok: true; readonly artifact: RallyArtifact }
  | { readonly ok: false; readonly reason: 'not_found' | 'ambiguous' };

export interface RallyPost {
  /** The post's ObjectID. */
  readonly id: string;
  /** Plain text of the post. */
  readonly text: string;
  /** Unix milliseconds. */
  readonly createdAt: number;
  /** ObjectID of the post's author, as Rally reports it. */
  readonly userId: string | null;
  /** Ref path of the artifact the post belongs to. */
  readonly artifactRef: string | null;
}

type RallyReadError = TrackerError | TrackerAuthError;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refOf(value: unknown): unknown {
  return isRecord(value) ? value['_ref'] : undefined;
}

const trackerErr = (operation: string, message: string) => new TrackerError({ tracker: 'rally', operation, message });

export class RallyDiscussions {
  constructor(
    private readonly api: RallyRestApi,
    private readonly workspace: string | undefined,
  ) {}

  /** Posts created after `sinceMs`, oldest first, one page of at most 200. */
  listPosts(sinceMs: number): Effect.Effect<RallyPost[], RallyReadError> {
    return this.api
      .query({
        type: 'conversationpost',
        query: `(CreationDate > "${new Date(sinceMs).toISOString()}")`,
        fetch: ['ObjectID', 'Text', 'User', 'CreationDate', 'Artifact'],
        order: 'CreationDate,ObjectID',
        limit: RALLY_POST_PAGE_SIZE,
        ...this.scope(),
      })
      .pipe(
        Effect.map((result) => {
          const posts: RallyPost[] = [];
          for (const row of result.QueryResult.Results ?? []) {
            if (!isRecord(row)) continue;
            const id = rallyObjectId(row['ObjectID']);
            const createdAt = typeof row['CreationDate'] === 'string' ? Date.parse(row['CreationDate']) : Number.NaN;
            if (id === null || !Number.isFinite(createdAt)) continue;
            posts.push({
              id,
              text: rallyPlainText(row['Text']),
              createdAt,
              userId: rallyObjectId(refOf(row['User'])),
              artifactRef: rallyRefPath(refOf(row['Artifact'])),
            });
          }
          return posts;
        }),
      );
  }

  /** Pins the artifact a ref names: its ObjectID and its exact FormattedID must name one and the same object. */
  resolveArtifact(ref: string): Effect.Effect<RallyArtifactResolution, RallyReadError> {
    const path = rallyRefPath(ref);
    const objectId = rallyObjectId(path);
    if (path === null || objectId === null) return Effect.succeed({ ok: false, reason: 'not_found' });
    const typePath = path.slice(1, path.length - objectId.length - 1);
    const notFound: RallyArtifactResolution = { ok: false, reason: 'not_found' };
    const self = this;
    return Effect.gen(function* () {
      const byId = yield* self.api.query({
        type: typePath,
        query: `(ObjectID = ${objectId})`,
        fetch: ['ObjectID', 'FormattedID', 'Project', '_ref'],
        ...self.scope(),
      });
      const row = (byId.QueryResult.Results ?? []).find((candidate) => isRecord(candidate) && rallyObjectId(candidate['ObjectID']) === objectId);
      if (!isRecord(row)) return notFound;
      const formattedId = typeof row['FormattedID'] === 'string' ? row['FormattedID'] : null;
      const projectId = rallyObjectId(refOf(row['Project']));
      if (formattedId === null || projectId === null || !/^[A-Za-z]+\d+$/.test(formattedId)) return notFound;

      const byFormattedId = yield* self.api.query({
        type: 'artifact',
        query: `(FormattedID = "${formattedId}")`,
        fetch: ['ObjectID', 'FormattedID'],
        ...self.scope(),
      });
      const rows = exactFormattedIdRows(byFormattedId.QueryResult.Results ?? [], formattedId);
      if (rows.length === 0) return notFound;
      if (rows.length > 1 || rallyObjectId((rows[0] as Record<string, unknown>)['ObjectID']) !== objectId) {
        return { ok: false, reason: 'ambiguous' } as const;
      }
      const artifact: RallyArtifact = { objectId, formattedId, ref: path, projectId, url: `${self.baseUrl()}/#/detail/${typePath}/${objectId}` };
      return { ok: true, artifact } as const;
    });
  }

  /** Whether `projectId` is `rootId` or one of its descendants, following `Parent` at most 20 levels. */
  projectWithin(projectId: string, rootId: string): Effect.Effect<boolean, RallyReadError> {
    if (projectId === rootId) return Effect.succeed(true);
    const self = this;
    return Effect.gen(function* () {
      let current = projectId;
      for (let level = 0; level < RALLY_PROJECT_MAX_DEPTH; level += 1) {
        const result = yield* self.api.query({
          type: 'project',
          query: `(ObjectID = ${current})`,
          fetch: ['ObjectID', 'Parent'],
          ...self.scope(),
        });
        const row = (result.QueryResult.Results ?? []).find((candidate) => isRecord(candidate) && rallyObjectId(candidate['ObjectID']) === current);
        // A project or parent the key cannot see ends the walk: refused.
        const parent = isRecord(row) ? rallyObjectId(refOf(row['Parent'])) : null;
        if (parent === null) return false;
        if (parent === rootId) return true;
        current = parent;
      }
      return false;
    });
  }

  /** True only when Rally marks the `User` attribute of ConversationPost read-only, so a client cannot set a post's author. */
  authorIsServerSet(): Effect.Effect<boolean, RallyReadError> {
    const self = this;
    return Effect.gen(function* () {
      const types = yield* self.api.query({
        type: 'typedefinition',
        query: '(ElementName = "ConversationPost")',
        fetch: ['ObjectID', 'ElementName'],
      });
      const type = (types.QueryResult.Results ?? []).find((row) => isRecord(row) && row['ElementName'] === 'ConversationPost');
      const typeId = isRecord(type) ? rallyObjectId(type['ObjectID']) : null;
      if (typeId === null) return false;
      const attributes = yield* self.api.query({
        type: `typedefinition/${typeId}/Attributes`,
        fetch: ['ElementName', 'ReadOnly'],
        limit: 200,
      });
      const user = (attributes.QueryResult.Results ?? []).find((row) => isRecord(row) && row['ElementName'] === 'User');
      return isRecord(user) && user['ReadOnly'] === true;
    });
  }

  /** ObjectID of the user whose API key this is; null when Rally answers something else (PAN-7892). */
  currentUser(): Effect.Effect<string | null, RallyReadError> {
    return this.api.currentUser().pipe(
      Effect.map((body) => {
        const user = isRecord(body) ? body['User'] : undefined;
        return isRecord(user) ? rallyObjectId(user['ObjectID']) : null;
      }),
    );
  }

  /** Creates a post on the artifact `artifactRef` names; returns the new post's ObjectID. */
  addPost(artifactRef: string, html: string): Effect.Effect<string, TrackerError> {
    return this.api
      .create({ type: 'conversationpost', data: { Artifact: artifactRef, Text: html }, fetch: ['ObjectID'] })
      .pipe(
        Effect.flatMap((result) => {
          const id = rallyObjectId(isRecord(result.CreateResult?.Object) ? result.CreateResult.Object['ObjectID'] : undefined);
          return id === null ? Effect.fail(trackerErr('addPost', 'Rally created a post without an ObjectID')) : Effect.succeed(id);
        }),
      );
  }

  private scope(): { workspace?: string } {
    return this.workspace ? { workspace: this.workspace } : {};
  }

  private baseUrl(): string {
    return this.api.server.replace(/\/slm\/webservice\/?.*$/, '').replace(/\/+$/, '');
  }
}
