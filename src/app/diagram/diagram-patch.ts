import { EntityModel } from '../model/entity.model';
import { LinkDataModel } from '../model/link-data.model';

/** A diagram detached from GoJS: plain copies that GoJS never mutates. */
export interface DiagramState {
  entities: EntityModel[];
  relationships: LinkDataModel[];
}

/**
 * What one client changed since the last state the server sent it. It is the
 * body of /app/patch (plus the projectId): the backend applies it element by
 * element, so changes made by other collaborators to other tables survive.
 */
export interface DiagramPatch {
  createdNodes: EntityModel[];
  updatedNodes: EntityModel[];
  removedNodeIds: string[];
  createdLinks: LinkDataModel[];
  updatedLinks: LinkDataModel[];
  removedLinkIds: string[];
}

interface Identified {
  id: string;
}

// GoJS tags every data object with bookkeeping keys such as __gohashid.
const isGoJsKey = (key: string): boolean => key.startsWith('__');

/**
 * Deep copy of the diagram without GoJS keys. Positions become numbers: the
 * backend stores them as strings, and a "10" against a 10 would otherwise look
 * like a move.
 */
export function snapshotDiagram(entities: EntityModel[], relationships: LinkDataModel[]): DiagramState {
  const copy = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value, (key, field) => (isGoJsKey(key) ? undefined : field)));

  return {
    entities: copy(entities).map((entity: EntityModel) => ({
      ...entity,
      location: { x: Number(entity.location?.x ?? 0), y: Number(entity.location?.y ?? 0) }
    })),
    relationships: copy(relationships)
  };
}

// Key order and null fields differ between what the backend returns and what
// the editor builds, so neither may count as a change.
function canonical(value: unknown): string {
  return JSON.stringify(value, (key, field) => {
    if (field === null || isGoJsKey(key)) {
      return undefined;
    }
    if (typeof field === 'object' && !Array.isArray(field)) {
      return Object.keys(field).sort().reduce((sorted: Record<string, unknown>, key) => {
        sorted[key] = field[key];
        return sorted;
      }, {});
    }
    return field;
  });
}

/** Whether two versions of a table differ in nothing but their position. */
export function isSameStructure(one: EntityModel, other: EntityModel): boolean {
  return canonical({ ...one, location: null }) === canonical({ ...other, location: null });
}

// Elements without an id (links saved before links had one) cannot be addressed
// by a patch, so they are left out of it.
function identified<T extends Identified>(elements: T[]): T[] {
  return elements.filter(element => element.id);
}

function createdElements<T extends Identified>(base: T[], local: T[]): T[] {
  const before = new Set(base.map(element => element.id));
  return identified(local).filter(element => !before.has(element.id));
}

function updatedElements<T extends Identified>(base: T[], local: T[]): T[] {
  const before = new Map(identified(base).map(element => [element.id, canonical(element)]));
  return local.filter(element => before.has(element.id) && before.get(element.id) !== canonical(element));
}

function removedIds<T extends Identified>(base: T[], local: T[]): string[] {
  const kept = new Set(local.map(element => element.id));
  return identified(base).filter(element => !kept.has(element.id)).map(element => element.id);
}

export function diffDiagram(base: DiagramState, local: DiagramState): DiagramPatch {
  return {
    createdNodes: createdElements(base.entities, local.entities),
    updatedNodes: updatedElements(base.entities, local.entities),
    removedNodeIds: removedIds(base.entities, local.entities),
    createdLinks: createdElements(base.relationships, local.relationships),
    updatedLinks: updatedElements(base.relationships, local.relationships),
    removedLinkIds: removedIds(base.relationships, local.relationships)
  };
}

export function isEmptyPatch(patch: DiagramPatch): boolean {
  return patch.createdNodes.length === 0 && patch.updatedNodes.length === 0 && patch.removedNodeIds.length === 0
    && patch.createdLinks.length === 0 && patch.updatedLinks.length === 0 && patch.removedLinkIds.length === 0;
}

// An update to an element that is gone is dropped: another collaborator deleted
// it, and applying the update would bring it back.
function mergeById<T extends Identified>(current: T[], created: T[], updated: T[], removed: string[]): T[] {
  const removedSet = new Set(removed);
  const changes = new Map([...updated, ...created].map(element => [element.id, element]));
  const known = new Set(current.map(element => element.id));

  return current
    .map(element => changes.get(element.id) ?? element)
    .concat(created.filter(element => !known.has(element.id)))
    .filter(element => !removedSet.has(element.id));
}

// Links name their tables by key, so they follow a table that was renamed. A name
// another table still has is left as it is.
function followRenames(links: LinkDataModel[], before: EntityModel[], after: EntityModel[]): LinkDataModel[] {
  const keyBefore = new Map(before.map(entity => [entity.id, entity.key]));
  const renamed = new Map(after.map(entity => [keyBefore.get(entity.id) ?? entity.key, entity.key]));
  after.forEach(entity => renamed.delete(entity.key));

  return links.map(link => ({
    ...link,
    from: renamed.get(link.from) ?? link.from,
    to: renamed.get(link.to) ?? link.to
  }));
}

function withoutDanglingLinks(links: LinkDataModel[], entities: EntityModel[]): LinkDataModel[] {
  const keys = new Set(entities.map(entity => entity.key));
  return links.filter(link => keys.has(link.from) && keys.has(link.to));
}

/** Same merge rules as the backend, used to replay pending local changes on a newer server state. */
export function applyDiagramPatch(state: DiagramState, patch: DiagramPatch): DiagramState {
  const entities = mergeById(state.entities, patch.createdNodes, patch.updatedNodes, patch.removedNodeIds);
  // A link change that names a missing table is dropped before the merge, so it
  // does not take the current link with it.
  const relationships = mergeById(
    followRenames(state.relationships, state.entities, entities),
    withoutDanglingLinks(patch.createdLinks, entities),
    withoutDanglingLinks(patch.updatedLinks, entities),
    patch.removedLinkIds
  );
  return { entities, relationships: withoutDanglingLinks(relationships, entities) };
}

function revertById<T extends Identified>(local: T[], base: T[], ids: string[]): T[] {
  const reverted = base.filter(element => ids.includes(element.id));
  const versions = new Map(reverted.map(element => [element.id, element]));
  const known = new Set(local.map(element => element.id));

  return local
    .filter(element => !ids.includes(element.id) || versions.has(element.id))
    .map(element => versions.get(element.id) ?? element)
    .concat(reverted.filter(element => !known.has(element.id)));
}

/**
 * Takes the given elements back to their version in the base state; the ones it
 * does not have are dropped. Links that followed a rename undone here follow it back.
 */
export function revertElements(
  local: DiagramState, base: DiagramState, nodeIds: string[], linkIds: string[]
): DiagramState {
  const entities = revertById(local.entities, base.entities, nodeIds);
  const links = followRenames(local.relationships, local.entities, entities);
  return { entities, relationships: withoutDanglingLinks(revertById(links, base.relationships, linkIds), entities) };
}
