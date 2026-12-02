import { expect, test } from '@playwright/test';
import {
  addMember,
  addTable,
  closeTableEditor,
  createMember,
  createProject,
  doubleClickTable,
  expectTables,
  Member,
  openSession,
  openTableEditor,
  renameOpenTable,
  reopen,
  seedTables,
  tableKeys,
  timeWhenTableAppears
} from './support/erd';

/**
 * Collaboration test plan. Every case opens real browsers for different
 * members of one project and checks, in the other browsers, what a user
 * would see. Each case gets its own project, and its starting tables are
 * seeded through the SQL import before the browsers open, so a case only
 * depends on the behaviour it checks.
 */
const run = `${Date.now()}`;
let owner: Member;
let editor: Member;
let viewer: Member;

test.beforeAll(async () => {
  owner = await createMember('owner', run);
  editor = await createMember('editor', run);
  viewer = await createMember('viewer', run);
});

async function newProject(name: string, tables: string[] = []): Promise<string> {
  const projectName = `${name} ${run}`;
  const projectId = await createProject(owner, projectName);
  await addMember(owner, projectId, editor, 'EDITOR');
  await addMember(owner, projectId, viewer, 'VIEWER');
  if (tables.length > 0) {
    await seedTables(owner, projectId, tables);
  }
  return projectName;
}

test('CT-01 a table added by one member appears for the other members', async ({ browser }) => {
  const project = await newProject('CT-01');
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);
  const viewerSession = await openSession(browser, viewer, project);

  const editorSees = timeWhenTableAppears(editorSession.page, 'table1');
  const viewerSees = timeWhenTableAppears(viewerSession.page, 'table1');
  const clickedAt = await addTable(ownerSession.page);

  const [editorAt, viewerAt] = await Promise.all([editorSees, viewerSees]);
  test.info().annotations.push(
    { type: 'latency-ms editor', description: String(editorAt - clickedAt) },
    { type: 'latency-ms viewer', description: String(viewerAt - clickedAt) }
  );
});

test('CT-02 a table renamed in the editor is renamed for the other members', async ({ browser }) => {
  const project = await newProject('CT-02', ['table1']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);

  await openTableEditor(editorSession.page, 'table1');
  await renameOpenTable(editorSession.page, 'customers');

  await expectTables(ownerSession.page, ['customers']);
});

test('CT-03 a table being edited is locked for the other members until it is released', async ({ browser }) => {
  const project = await newProject('CT-03', ['table1']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);

  await openTableEditor(editorSession.page, 'table1');
  await ownerSession.page.waitForTimeout(1000);
  await doubleClickTable(ownerSession.page, 'table1');

  await expect.poll(() => ownerSession.dialogs.join(' | ')).toContain('Being edited by');
  await expect(ownerSession.page.locator('#entityName')).toBeHidden();

  await closeTableEditor(editorSession.page);
  await ownerSession.page.waitForTimeout(1000);
  await openTableEditor(ownerSession.page, 'table1');
});

test('CT-04 a viewer cannot change the diagram', async ({ browser }) => {
  const project = await newProject('CT-04', ['table1']);
  const ownerSession = await openSession(browser, owner, project);
  const viewerSession = await openSession(browser, viewer, project);

  // The viewer's toolbar has no "Add New Table" button at all...
  await expect(viewerSession.page.locator('.add-table-btn')).toHaveCount(0);
  // ...and opening a table for editing is refused.
  await doubleClickTable(viewerSession.page, 'table1');

  await expect.poll(() => viewerSession.dialogs.join(' | ')).toContain('view-only access');
  await expect(viewerSession.page.locator('#entityName')).toBeHidden();
  await ownerSession.page.waitForTimeout(3000);
  expect(await tableKeys(ownerSession.page)).toEqual(['table1']);
});

test('CT-05 simultaneous edits to different tables are both kept', async ({ browser }) => {
  const project = await newProject('CT-05', ['table1', 'table2']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);

  await openTableEditor(ownerSession.page, 'table1');
  await openTableEditor(editorSession.page, 'table2');
  // Both saves land within the same 1.5 s autosave window.
  await Promise.all([
    renameOpenTable(ownerSession.page, 'orders'),
    renameOpenTable(editorSession.page, 'customers')
  ]);
  await ownerSession.page.waitForTimeout(4000);

  // What was stored is what any member gets when opening the project again.
  await reopen(ownerSession.page, project);
  await expectTables(ownerSession.page, ['customers', 'orders']);
  await reopen(editorSession.page, project);
  await expectTables(editorSession.page, ['customers', 'orders']);
});

test('CT-06 the diagram is kept after the page is reloaded', async ({ browser }) => {
  const project = await newProject('CT-06');
  const ownerSession = await openSession(browser, owner, project);
  await addTable(ownerSession.page);
  await addTable(ownerSession.page);
  await ownerSession.page.waitForTimeout(3000);

  await reopen(ownerSession.page, project);

  await expectTables(ownerSession.page, ['table1', 'table2']);
});

test('CT-07 the locks of a member who disconnects are released for the others', async ({ browser }) => {
  const project = await newProject('CT-07', ['table1']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);
  await openTableEditor(editorSession.page, 'table1');
  await ownerSession.page.waitForTimeout(1000);

  // The editor's browser goes away without closing the modal.
  await editorSession.close();
  const closedAt = Date.now();

  // How soon the server notices the closed connection depends on the network
  // between them (proxies may hold it open), so the owner keeps trying, as a
  // user would, and the time until the table is released is recorded.
  await expect(async () => {
    await doubleClickTable(ownerSession.page, 'table1');
    await expect(ownerSession.page.locator('#entityName')).toBeVisible({ timeout: 1000 });
  }).toPass({ intervals: [1000], timeout: 60_000 });
  test.info().annotations.push({ type: 'release-ms', description: String(Date.now() - closedAt) });
});

test('CT-11 which columns are NOT NULL is kept after the page is reloaded', async ({ browser }) => {
  const project = await newProject('CT-11', ['table1']);
  const { page } = await openSession(browser, owner, project);
  const notNull = page.getByTitle('Not Null');
  const addColumn = async (name: string) => {
    await page.getByRole('button', { name: 'New Attribute' }).click();
    await page.getByPlaceholder('Attribute name').last().fill(name);
  };
  await openTableEditor(page, 'table1');
  await addColumn('email');
  await notNull.last().check();
  await addColumn('phone');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#entityName')).toBeHidden();
  await page.waitForTimeout(3000);

  await reopen(page, project);
  await openTableEditor(page, 'table1');

  await expect(notNull).toHaveCount(3);
  // The import brought the key without NOT NULL, which a primary key has anyway.
  await expect(notNull.nth(0)).toBeChecked();
  await expect(notNull.nth(1)).toBeChecked();
  await expect(notNull.nth(2)).not.toBeChecked();
});
