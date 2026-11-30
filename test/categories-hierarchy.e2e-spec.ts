import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Cat = {
  id: string;
  name: string;
  parentId: string | null;
  displayOrder: number;
  isActive: boolean;
};
type Node = Cat & {
  depth: number;
  childCount: number;
  productCount: number;
  children: Node[];
};

/** Hierarchy: tree, descendants, ancestors (breadcrumb) and moving categories, at any depth. */
describe.skipIf(!migrationsAvailable)('category hierarchy (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;
  let nobody: Client;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    reader = await as(t, w.members.reader, w.tenantA);
    nobody = await as(t, w.members.nothing, w.tenantA);
  });
  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  const mk = async (
    name: string,
    parentId: string | null = null,
    extra: object = {},
    client: Client = alice,
  ) =>
    (await client.post('/categories', { name, parentId, ...extra }).expect(201))
      .body.data as Cat;

  const move = (id: string, body: object, client: Client = alice) =>
    client.patch(`/categories/${id}/move`, body);

  /** "Electronics(Laptops,Mobiles(Android))" for the nodes of a tree response. */
  const shape = (nodes: Node[]): string =>
    nodes
      .map((n) =>
        n.children.length ? `${n.name}(${shape(n.children)})` : n.name,
      )
      .join(',');

  const treeOf = async (query = '', client: Client = alice) =>
    (await client.get(`/categories/tree${query}`).expect(200)).body
      .data as Node[];

  const childNames = async (parentId: string | null) =>
    (
      (
        await alice
          .get(`/categories?parentId=${parentId ?? 'root'}`)
          .expect(200)
      ).body.data as Cat[]
    ).map((c) => c.name);

  describe('tree', () => {
    let electronics: Cat;
    let mobiles: Cat;
    let android: Cat;
    let laptops: Cat;
    beforeAll(async () => {
      electronics = await mk('Electronics', null, { displayOrder: 1 });
      await mk('Books', null, { displayOrder: 0 });
      mobiles = await mk('Mobiles', electronics.id, { displayOrder: 1 });
      laptops = await mk('Laptops', electronics.id, { displayOrder: 0 });
      android = await mk('Android', mobiles.id);
    });

    it('is not mistaken for a category id (200, not 400)', async () => {
      await alice.get('/categories/tree').expect(200);
    });

    it('nests categories at any level, siblings by display order then name', async () => {
      const tree = await treeOf();
      expect(shape(tree)).toBe('Books,Electronics(Laptops,Mobiles(Android))');
      const e = tree[1];
      expect(e).toMatchObject({ depth: 1, childCount: 2, parentId: null });
      expect(e.children[1]).toMatchObject({
        name: 'Mobiles',
        depth: 2,
        parentId: electronics.id,
      });
      expect(e.children[1].children[0]).toMatchObject({
        name: 'Android',
        depth: 3,
        childCount: 0,
        children: [],
      });
    });

    it('returns only a subtree for rootId', async () => {
      const sub = await treeOf(`?rootId=${mobiles.id}`);
      expect(shape(sub)).toBe('Mobiles(Android)');
      expect(sub[0].depth).toBe(1);
    });

    it('rejects a bad or unknown rootId and a bad flag', async () => {
      await alice.get('/categories/tree?rootId=nope').expect(400);
      await alice.get(`/categories/tree?rootId=${randomUUID()}`).expect(404);
      await alice.get('/categories/tree?isActive=maybe').expect(400);
    });

    it('hides an inactive category with its whole branch for isActive=true, and shows everything by default', async () => {
      await alice
        .patch(`/categories/${mobiles.id}`, { isActive: false })
        .expect(200);
      expect(shape(await treeOf('?isActive=true'))).toBe(
        'Books,Electronics(Laptops)',
      );
      expect(shape(await treeOf())).toBe(
        'Books,Electronics(Laptops,Mobiles(Android))',
      );
      expect(shape(await treeOf('?isActive=false'))).toBe(
        'Books,Electronics(Laptops,Mobiles(Android))',
      );
      // childCount follows what is returned
      const pruned = await treeOf('?isActive=true');
      expect(pruned[1].childCount).toBe(1);
      // a requested root that is inactive gives an empty answer when only active ones are wanted
      expect(await treeOf(`?rootId=${mobiles.id}&isActive=true`)).toEqual([]);
      // an inactive grandparent hides an active child
      expect(
        shape(await treeOf(`?rootId=${electronics.id}&isActive=true`)),
      ).toBe('Electronics(Laptops)');
      await alice
        .patch(`/categories/${mobiles.id}`, { isActive: true })
        .expect(200);
      expect(android.isActive).toBe(true);
    });

    it('counts products by primary category', async () => {
      await alice
        .post('/products', {
          name: 'Phone',
          price: '10',
          categoryId: mobiles.id,
        })
        .expect(201);
      const found = (
        await treeOf(`?rootId=${electronics.id}`)
      )[0].children.find((n) => n.id === mobiles.id);
      expect(found?.productCount).toBe(1);
      expect(laptops.name).toBe('Laptops');
    });

    it('is limited to the caller organization and to members with Products access', async () => {
      expect(shape(await treeOf('', bob))).toBe('');
      await mk('Bobs Only', null, {}, bob);
      expect(shape(await treeOf('', bob))).toBe('Bobs Only');
      expect(shape(await treeOf())).not.toContain('Bobs Only');
      await alice
        .get(`/categories/tree?rootId=${(await treeOf('', bob))[0].id}`)
        .expect(404);
      await reader.get('/categories/tree').expect(200);
      await nobody.get('/categories/tree').expect(403);
    });
  });

  describe('deep nesting', () => {
    it('supports five levels and a chain of 60 levels (no fixed depth limit)', async () => {
      let parent: string | null = null;
      const ids: string[] = [];
      for (let i = 1; i <= 60; i++) {
        const c = await mk(`Deep ${i}`, parent);
        ids.push(c.id);
        parent = c.id;
      }
      const tree = await treeOf(`?rootId=${ids[0]}`);
      let node = tree[0];
      let depth = 1;
      while (node.children.length) {
        node = node.children[0];
        depth++;
      }
      expect(depth).toBe(60);
      expect(node.name).toBe('Deep 60');
      expect(node.depth).toBe(60);

      const five = (
        await alice
          .get(`/categories/${ids[4]}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as { name: string; depth: number }[];
      expect(five.map((a) => a.name)).toEqual([
        'Deep 1',
        'Deep 2',
        'Deep 3',
        'Deep 4',
        'Deep 5',
      ]);

      // The cycle check also covers the whole chain: the top cannot go under the bottom.
      const res = await move(ids[0], { parentId: ids[59] }).expect(400);
      expect(res.body.error.code).toBe('CATEGORY_CYCLE');
      // ...and the bottom can go under the top.
      await move(ids[59], { parentId: ids[0] }).expect(200);
      const after = (
        await alice.get(`/categories/${ids[59]}/ancestors`).expect(200)
      ).body.data as { id: string }[];
      expect(after.map((a) => a.id)).toEqual([ids[0]]);
    });
  });

  describe('descendants and ancestors', () => {
    let a: Cat;
    let b: Cat;
    let c: Cat;
    let d: Cat;
    beforeAll(async () => {
      a = await mk('Desc A');
      b = await mk('Desc B', a.id, { displayOrder: 1 });
      d = await mk('Desc D', a.id, { displayOrder: 0 });
      c = await mk('Desc C', b.id);
    });

    it('lists everything below a category, parents first, without the category itself', async () => {
      const list = (
        await alice.get(`/categories/${a.id}/descendants`).expect(200)
      ).body.data as (Cat & { depth: number; childCount: number })[];
      expect(list.map((n) => [n.name, n.depth])).toEqual([
        ['Desc D', 1],
        ['Desc B', 1],
        ['Desc C', 2],
      ]);
      expect(list[1].childCount).toBe(1);
      expect(
        (await alice.get(`/categories/${c.id}/descendants`).expect(200)).body
          .data,
      ).toEqual([]);
    });

    it('hides inactive branches from descendants when asked', async () => {
      await alice.patch(`/categories/${b.id}`, { isActive: false }).expect(200);
      const active = (
        await alice
          .get(`/categories/${a.id}/descendants?isActive=true`)
          .expect(200)
      ).body.data as Cat[];
      expect(active.map((n) => n.name)).toEqual(['Desc D']);
      const all = (
        await alice.get(`/categories/${a.id}/descendants`).expect(200)
      ).body.data as Cat[];
      expect(all).toHaveLength(3);
      await alice.patch(`/categories/${b.id}`, { isActive: true }).expect(200);
    });

    it('builds the path to a category, with or without the category itself', async () => {
      const up = (await alice.get(`/categories/${c.id}/ancestors`).expect(200))
        .body.data as { name: string; depth: number; slug: string }[];
      expect(up.map((x) => [x.name, x.depth])).toEqual([
        ['Desc A', 1],
        ['Desc B', 2],
      ]);
      expect(up[0].slug).toBeTruthy();
      const crumb = (
        await alice
          .get(`/categories/${c.id}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as { name: string; depth: number }[];
      expect(crumb.map((x) => x.name)).toEqual(['Desc A', 'Desc B', 'Desc C']);
      expect(crumb.map((x) => x.depth)).toEqual([1, 2, 3]);
      expect(
        (await alice.get(`/categories/${a.id}/ancestors`).expect(200)).body
          .data,
      ).toEqual([]);
      expect(
        (
          await alice
            .get(`/categories/${a.id}/ancestors?includeSelf=true`)
            .expect(200)
        ).body.data,
      ).toHaveLength(1);
      expect(d.parentId).toBe(a.id);
    });

    it('validates input and stays inside the organization', async () => {
      await alice.get('/categories/nope/descendants').expect(400);
      await alice
        .get(`/categories/${a.id}/ancestors?includeSelf=maybe`)
        .expect(400);
      await alice
        .get(`/categories/${a.id}/descendants?isActive=maybe`)
        .expect(400);
      for (const path of ['descendants', 'ancestors']) {
        await alice.get(`/categories/${randomUUID()}/${path}`).expect(404);
        await bob.get(`/categories/${a.id}/${path}`).expect(404);
      }
      await reader.get(`/categories/${a.id}/ancestors`).expect(200);
      await nobody.get(`/categories/${a.id}/descendants`).expect(403);
    });
  });

  describe('moving', () => {
    it('moves a category to another valid parent and keeps its whole branch', async () => {
      const root1 = await mk('Move Root 1');
      const root2 = await mk('Move Root 2');
      const mid = await mk('Move Mid', root1.id);
      const leaf = await mk('Move Leaf', mid.id);
      const res = await move(mid.id, { parentId: root2.id }).expect(200);
      expect(res.body.data).toMatchObject({
        id: mid.id,
        parentId: root2.id,
        parentName: 'Move Root 2',
      });
      expect(shape(await treeOf(`?rootId=${root2.id}`))).toBe(
        'Move Root 2(Move Mid(Move Leaf))',
      );
      expect(shape(await treeOf(`?rootId=${root1.id}`))).toBe('Move Root 1');
      const stillThere = (await alice.get(`/categories/${leaf.id}`).expect(200))
        .body.data as Cat;
      expect(stillThere.parentId).toBe(mid.id);
    });

    it('moves a category to the top level, with its children', async () => {
      const top = await mk('Top Parent');
      const sub = await mk('Becomes Root', top.id);
      const kid = await mk('Kid Of Sub', sub.id);
      const res = await move(sub.id, { parentId: null }).expect(200);
      expect(res.body.data.parentId).toBeNull();
      expect(res.body.data.parentName).toBeNull();
      const tree = await treeOf(`?rootId=${sub.id}`);
      expect(shape(tree)).toBe('Becomes Root(Kid Of Sub)');
      expect(kid.parentId).toBe(sub.id);
    });

    it('refuses to move a category under itself', async () => {
      const c = await mk('Self Move');
      const res = await move(c.id, { parentId: c.id }).expect(400);
      expect(res.body.error.code).toBe('CATEGORY_CYCLE');
      expect(res.body.message).toMatch(/under itself/);
    });

    it('refuses to move a category under a child or a deep descendant, and changes nothing', async () => {
      const a = await mk('Cycle A');
      const b = await mk('Cycle B', a.id);
      const c = await mk('Cycle C', b.id);
      const e = await mk('Cycle E', c.id);
      for (const target of [b.id, c.id, e.id]) {
        const res = await move(a.id, { parentId: target }).expect(400);
        expect(res.body.error.code).toBe('CATEGORY_CYCLE');
        expect(res.body.message).toMatch(/subcategories/);
      }
      expect(shape(await treeOf(`?rootId=${a.id}`))).toBe(
        'Cycle A(Cycle B(Cycle C(Cycle E)))',
      );
      const unchanged = (await alice.get(`/categories/${a.id}`).expect(200))
        .body.data as Cat;
      expect(unchanged.parentId).toBeNull();
    });

    it('applies the same cycle rules to PATCH with a parentId', async () => {
      const a = await mk('Patch A');
      const b = await mk('Patch B', a.id);
      const res = await alice
        .patch(`/categories/${a.id}`, { parentId: b.id })
        .expect(400);
      expect(res.body.error.code).toBe('CATEGORY_CYCLE');
    });

    it('rejects an unknown parent, a parent of another organization, a missing parentId and bad input', async () => {
      const c = await mk('Move Errors');
      const foreign = await mk('Foreign Parent', null, {}, bob);
      const missing = await move(c.id, { parentId: randomUUID() }).expect(400);
      expect(missing.body.error.code).toBe('PARENT_NOT_FOUND');
      const cross = await move(c.id, { parentId: foreign.id }).expect(400);
      expect(cross.body.error.code).toBe('PARENT_NOT_FOUND');
      await move(c.id, {}).expect(400);
      await move(c.id, { parentId: 'nope' }).expect(400);
      await move(c.id, { parentId: null, displayOrder: -1 }).expect(400);
      await move(c.id, { parentId: null, displayOrder: 1.5 }).expect(400);
      await move(c.id, { parentId: null, extra: true }).expect(400);
    });

    it('returns 404 for a missing category or one of another organization, and 403 without permission', async () => {
      const mine = await mk('Mine To Move');
      await move(randomUUID(), { parentId: null }).expect(404);
      await move(mine.id, { parentId: null }, bob).expect(404);
      await move(mine.id, { parentId: null }, reader).expect(403);
      await move(mine.id, { parentId: null }, nobody).expect(403);
    });

    it('is allowed to keep the same parent and to move a top-level category to the top level', async () => {
      const p = await mk('Same Parent');
      const c = await mk('Same Child', p.id);
      await move(c.id, { parentId: p.id }).expect(200);
      await move(p.id, { parentId: null }).expect(200);
    });

    it('does not let two opposite moves at once create a loop', async () => {
      const a = await mk('Race A');
      const b = await mk('Race B');
      const [r1, r2] = await Promise.all([
        move(a.id, { parentId: b.id }),
        move(b.id, { parentId: a.id }),
      ]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 400]);
      const ancestorsOfA = (
        await alice
          .get(`/categories/${a.id}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as { id: string }[];
      const ancestorsOfB = (
        await alice
          .get(`/categories/${b.id}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as { id: string }[];
      // One is the parent of the other; never both.
      expect(Math.abs(ancestorsOfA.length - ancestorsOfB.length)).toBe(1);
    });
  });

  describe('order when moving', () => {
    it('puts a moved category last among its new siblings when no order is given', async () => {
      const parent = await mk('Order Parent');
      await mk('Sib 1', parent.id, { displayOrder: 0 });
      await mk('Sib 2', parent.id, { displayOrder: 1 });
      await mk('Sib 3', parent.id, { displayOrder: 4 });
      const mover = await mk('Mover');
      const res = await move(mover.id, { parentId: parent.id }).expect(200);
      expect(res.body.data.displayOrder).toBe(5);
      expect(await childNames(parent.id)).toEqual([
        'Sib 1',
        'Sib 2',
        'Sib 3',
        'Mover',
      ]);
    });

    it('gives the first child of an empty parent order 0, and moves within the same parent to the end', async () => {
      const empty = await mk('Empty Parent');
      const x = await mk('First Child');
      expect(
        (await move(x.id, { parentId: empty.id }).expect(200)).body.data
          .displayOrder,
      ).toBe(0);
      const y = await mk('Second Child', empty.id, { displayOrder: 3 });
      expect(y.displayOrder).toBe(3);
      const again = await move(x.id, { parentId: empty.id }).expect(200);
      expect(again.body.data.displayOrder).toBe(4);
      expect(await childNames(empty.id)).toEqual([
        'Second Child',
        'First Child',
      ]);
    });

    it('takes an explicit position and makes room, so it never ties with a sibling', async () => {
      const parent = await mk('Slot Parent');
      await mk('Slot 0', parent.id, { displayOrder: 0 });
      await mk('Slot 1', parent.id, { displayOrder: 1 });
      await mk('Slot 2', parent.id, { displayOrder: 2 });
      const mover = await mk('Slotted');
      const res = await move(mover.id, {
        parentId: parent.id,
        displayOrder: 1,
      }).expect(200);
      expect(res.body.data.displayOrder).toBe(1);
      const kids = (
        await alice.get(`/categories?parentId=${parent.id}`).expect(200)
      ).body.data as Cat[];
      expect(kids.map((k) => [k.name, k.displayOrder])).toEqual([
        ['Slot 0', 0],
        ['Slotted', 1],
        ['Slot 1', 2],
        ['Slot 2', 3],
      ]);
      expect(new Set(kids.map((k) => k.displayOrder)).size).toBe(4);
    });

    it('does not touch the order of categories under other parents', async () => {
      const p1 = await mk('Untouched P1');
      const p2 = await mk('Untouched P2');
      await mk('U1', p1.id, { displayOrder: 7 });
      const mover = await mk('U Mover');
      await move(mover.id, { parentId: p2.id, displayOrder: 0 }).expect(200);
      const untouched = (
        await alice.get(`/categories?parentId=${p1.id}`).expect(200)
      ).body.data as Cat[];
      expect(untouched.map((c) => c.displayOrder)).toEqual([7]);
    });
  });

  describe('bad data left by direct database edits', () => {
    it('terminates on a loop that bypassed the service, and still moves other categories', async () => {
      const a = await mk('Loop A');
      const b = await mk('Loop B', a.id);
      await t.db.asOwner((pg) =>
        pg.query('update categories set parent_id = $1 where id = $2', [
          b.id,
          a.id,
        ]),
      );
      // The loop has no top-level category, so the tree cannot reach it; every query still answers.
      expect(shape(await treeOf())).not.toContain('Loop A');
      const desc = (
        await alice.get(`/categories/${a.id}/descendants`).expect(200)
      ).body.data as Cat[];
      expect(desc.map((c) => c.name)).toEqual(['Loop B']);
      const up = (
        await alice
          .get(`/categories/${a.id}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as { name: string }[];
      expect(up.map((x) => x.name)).toEqual(['Loop B', 'Loop A']);
      // Moving a loop member to the top level repairs it.
      await move(a.id, { parentId: null }).expect(200);
      expect(shape(await treeOf(`?rootId=${a.id}`))).toBe('Loop A(Loop B)');
    });
  });
});
