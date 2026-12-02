import { EntityModel } from '../model/entity.model';
import { LinkDataModel } from '../model/link-data.model';
import {
  applyDiagramPatch,
  DiagramState,
  diffDiagram,
  DiagramPatch,
  isEmptyPatch,
  isSameStructure,
  revertElements,
  snapshotDiagram
} from './diagram-patch';
import { makeAttribute } from '../../testing/fixtures';

describe('diagram-patch', () => {
  const entity = (id: string, key: string, x = 0): EntityModel =>
    ({ id, key, items: [], location: { x, y: 0 } });
  const link = (id: string, from: string, to: string): LinkDataModel =>
    ({ id, from, to, text: null, toText: 1 });
  const state = (entities: EntityModel[], relationships: LinkDataModel[] = []): DiagramState =>
    ({ entities, relationships });
  const none: DiagramPatch = {
    createdNodes: [], updatedNodes: [], removedNodeIds: [], createdLinks: [], updatedLinks: [], removedLinkIds: []
  };

  describe('snapshotDiagram', () => {
    it('should copy the diagram without the GoJS bookkeeping keys', () => {
      const tracked = { ...entity('e1', 'users'), __gohashid: 42 } as EntityModel;

      const snapshot = snapshotDiagram([tracked], [link('l1', 'e1', 'e1')]);

      expect(snapshot.entities[0]).toEqual(entity('e1', 'users'));
      expect(snapshot.entities[0]).not.toBe(tracked);
      expect(snapshot.relationships).toEqual([link('l1', 'e1', 'e1')]);
    });

    it('should turn the positions the backend sends as strings into numbers', () => {
      const fromServer = { ...entity('e1', 'users'), location: { x: '10', y: '20' } } as unknown as EntityModel;

      expect(snapshotDiagram([fromServer], []).entities[0].location).toEqual({ x: 10, y: 20 });
    });

    it('should place a table without a position at the origin', () => {
      const unplaced = { id: 'e1', key: 'users', items: [] } as unknown as EntityModel;

      expect(snapshotDiagram([unplaced], []).entities[0].location).toEqual({ x: 0, y: 0 });
    });
  });

  describe('diffDiagram', () => {
    it('should tell the created tables and links from the updated and removed ones', () => {
      const base = state(
        [entity('e1', 'users'), entity('e2', 'orders'), entity('e4', 'cities')],
        [link('l1', 'orders', 'users'), link('l3', 'users', 'cities'), link('l4', 'cities', 'cities')]
      );
      const local = state(
        [entity('e1', 'customers'), entity('e3', 'products'), entity('e4', 'cities')],
        [link('l2', 'products', 'customers'), link('l3', 'customers', 'cities'), link('l4', 'cities', 'cities')]
      );

      expect(diffDiagram(base, local)).toEqual({
        createdNodes: [entity('e3', 'products')],
        updatedNodes: [entity('e1', 'customers')],
        removedNodeIds: ['e2'],
        createdLinks: [link('l2', 'products', 'customers')],
        updatedLinks: [link('l3', 'customers', 'cities')],
        removedLinkIds: ['l1']
      });
    });

    it('should not count key order or null fields as a change', () => {
      const fromServer = { location: { y: 0, x: 0 }, items: [], key: 'users', id: 'e1', firstEntityId: null };
      const local = entity('e1', 'users');

      const patch = diffDiagram(state([fromServer as unknown as EntityModel]), state([local]));

      expect(isEmptyPatch(patch)).toBeTrue();
    });

    it('should count a column that became NOT NULL as a change', () => {
      const users = (notNull: boolean) => ({ ...entity('e1', 'users'), items: [makeAttribute({ notNull })] });

      expect(diffDiagram(state([users(false)]), state([users(true)])).updatedNodes).toEqual([users(true)]);
    });

    it('should count a move as a change', () => {
      expect(diffDiagram(state([entity('e1', 'users', 0)]), state([entity('e1', 'users', 50)])).updatedNodes)
        .toEqual([entity('e1', 'users', 50)]);
    });

    it('should leave elements without an id out of the patch', () => {
      const legacy = { ...link('', 'e2', 'e1'), id: undefined } as unknown as LinkDataModel;

      const patch = diffDiagram(state([], [legacy]), state([], []));
      const added = diffDiagram(state([], []), state([], [legacy]));

      expect(patch.removedLinkIds).toEqual([]);
      expect(added.createdLinks).toEqual([]);
      expect(added.updatedLinks).toEqual([]);
    });
  });

  describe('isEmptyPatch', () => {
    it('should be true only when nothing changed', () => {
      expect(isEmptyPatch(none)).toBeTrue();
      expect(isEmptyPatch({ ...none, createdNodes: [entity('e1', 'users')] })).toBeFalse();
      expect(isEmptyPatch({ ...none, updatedNodes: [entity('e1', 'users')] })).toBeFalse();
      expect(isEmptyPatch({ ...none, removedNodeIds: ['e1'] })).toBeFalse();
      expect(isEmptyPatch({ ...none, createdLinks: [link('l1', 'users', 'users')] })).toBeFalse();
      expect(isEmptyPatch({ ...none, updatedLinks: [link('l1', 'users', 'users')] })).toBeFalse();
      expect(isEmptyPatch({ ...none, removedLinkIds: ['l1'] })).toBeFalse();
    });
  });

  describe('isSameStructure', () => {
    it('should ignore the position and the GoJS bookkeeping keys', () => {
      const tracked = { ...entity('e1', 'users', 50), __gohashid: 42 } as EntityModel;

      expect(isSameStructure(tracked, entity('e1', 'users', 0))).toBeTrue();
    });

    it('should see a change in the name or in the columns', () => {
      expect(isSameStructure(entity('e1', 'users'), entity('e1', 'customers'))).toBeFalse();
      expect(isSameStructure(entity('e1', 'users'), { ...entity('e1', 'users'), items: [makeAttribute()] })).toBeFalse();
    });
  });

  describe('applyDiagramPatch', () => {
    it('should replay local changes on top of a newer server state', () => {
      // The server already has another user's rename of e2; this client renamed e1.
      const server = state([entity('e1', 'users'), entity('e2', 'orders_renamed_by_b')]);
      const pending = diffDiagram(
        state([entity('e1', 'users'), entity('e2', 'orders')]),
        state([entity('e1', 'customers'), entity('e2', 'orders')])
      );

      expect(applyDiagramPatch(server, pending).entities)
        .toEqual([entity('e1', 'customers'), entity('e2', 'orders_renamed_by_b')]);
    });

    it('should append new elements and drop removed ones', () => {
      const server = state([entity('e1', 'users')], [link('l1', 'users', 'users')]);
      const patch = {
        ...none,
        createdNodes: [entity('e2', 'orders')],
        removedNodeIds: ['e1'],
        createdLinks: [link('l2', 'orders', 'orders')],
        removedLinkIds: ['l1']
      };

      expect(applyDiagramPatch(server, patch)).toEqual(state([entity('e2', 'orders')], [link('l2', 'orders', 'orders')]));
    });

    it('should not bring back a table that was moved here and deleted on the server', () => {
      const pending = diffDiagram(state([entity('e1', 'users', 0)]), state([entity('e1', 'users', 50)]));

      expect(applyDiagramPatch(state([]), pending).entities).toEqual([]);
    });

    it('should not bring back a link that was changed here and deleted on the server', () => {
      const tables = [entity('e1', 'users'), entity('e2', 'orders')];
      const changed = { ...link('l1', 'orders', 'users'), text: '1:1' };
      const pending = diffDiagram(state(tables, [link('l1', 'orders', 'users')]), state(tables, [changed]));

      expect(applyDiagramPatch(state(tables), pending).relationships).toEqual([]);
    });

    it('should keep a table created here that the server does not have yet', () => {
      const pending = diffDiagram(state([]), state([entity('e1', 'users')]));

      expect(applyDiagramPatch(state([entity('e2', 'orders')]), pending).entities)
        .toEqual([entity('e2', 'orders'), entity('e1', 'users')]);
    });

    it('should treat a creation the server already applied as an update', () => {
      const patch = { ...none, createdNodes: [entity('e1', 'users', 50)] };

      expect(applyDiagramPatch(state([entity('e1', 'users', 0)]), patch).entities)
        .toEqual([entity('e1', 'users', 50)]);
    });

    it('should not bring back an element that is both created and removed', () => {
      const patch = { ...none, createdNodes: [entity('e9', 'ghost')], removedNodeIds: ['e9'] };

      expect(applyDiagramPatch(state([]), patch).entities).toEqual([]);
    });

    it('should drop the links left without one of their tables', () => {
      const base = state([entity('e1', 'users'), entity('e2', 'orders')], [link('l1', 'orders', 'users')]);
      const local = state(base.entities, [{ ...link('l1', 'orders', 'users'), text: '1:1' }]);
      const pending = diffDiagram(base, local);

      // Another user deleted one of the tables of the link changed here.
      expect(applyDiagramPatch(state([base.entities[0]], base.relationships), pending).relationships).toEqual([]);
      expect(applyDiagramPatch(state([base.entities[1]], base.relationships), pending).relationships).toEqual([]);
    });

    it('should drop a link change that names a missing table without taking the link with it', () => {
      const tables = [entity('e1', 'users'), entity('e2', 'orders')];
      // The server already has the rename of users, and the link followed it.
      const server = state([entity('e1', 'clients'), entity('e2', 'orders')], [link('l1', 'orders', 'clients')]);
      const changed = { ...link('l1', 'orders', 'users'), text: '1:1' };
      const pending = diffDiagram(state(tables, [link('l1', 'orders', 'users')]), state(tables, [changed]));

      expect(applyDiagramPatch(server, pending).relationships).toEqual([link('l1', 'orders', 'clients')]);
    });

    it('should make the links of the server follow a table renamed here', () => {
      // Another user created l2 and l3 before learning that users was renamed.
      const server = state(
        [entity('e1', 'users'), entity('e2', 'orders')], [link('l2', 'orders', 'users'), link('l3', 'users', 'orders')]
      );
      const pending = { ...none, updatedNodes: [entity('e1', 'customers')] };

      expect(applyDiagramPatch(server, pending).relationships)
        .toEqual([link('l2', 'orders', 'customers'), link('l3', 'customers', 'orders')]);
    });

    it('should not move the links of a name that another table still has', () => {
      const server = state([entity('e1', 'users'), entity('e2', 'users')], [link('l1', 'users', 'users')]);
      const pending = { ...none, updatedNodes: [entity('e1', 'customers')] };

      expect(applyDiagramPatch(server, pending).relationships).toEqual([link('l1', 'users', 'users')]);
    });
  });

  describe('revertElements', () => {
    const base = state(
      [entity('e1', 'users'), entity('e2', 'orders')], [link('l1', 'orders', 'users')]
    );

    it('should take the rejected elements back to their version in the base', () => {
      const local = state(
        [entity('e1', 'customers'), entity('e2', 'orders', 50)], [{ ...link('l1', 'orders', 'customers'), text: '1:1' }]
      );

      // The move of e2 was not rejected, so it stays.
      expect(revertElements(local, base, ['e1'], ['l1']))
        .toEqual(state([entity('e1', 'users'), entity('e2', 'orders', 50)], base.relationships));
    });

    it('should bring back what was removed', () => {
      expect(revertElements(state([base.entities[0]]), base, ['e2'], ['l1'])).toEqual(base);
    });

    it('should drop what the base does not have, with its links', () => {
      const local = state(
        [...base.entities, entity('e3', 'cities')],
        [...base.relationships, link('l2', 'orders', 'users'), link('l3', 'users', 'cities')]
      );

      expect(revertElements(local, base, ['e3'], ['l2'])).toEqual(base);
    });

    it('should take back the links that followed an undone rename', () => {
      // The link was not part of the rejected patch: it followed the rename when
      // a newer state arrived.
      const local = state([entity('e1', 'customers'), entity('e2', 'orders')], [link('l1', 'orders', 'customers')]);

      expect(revertElements(local, base, ['e1'], [])).toEqual(base);
    });
  });
});
