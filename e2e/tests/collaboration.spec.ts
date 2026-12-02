import { expect, test } from '@playwright/test';
import {
  addMember,
  addTable,
  closeTableEditor,
  createMember,
  createProject,
  deleteTable,
  doubleClickTable,
  dragTable,
  expectTables,
  Member,
  openSession,
  openTableEditor,
  renameOpenTable,
  reopen,
  seedTables,
  tableKeys,
  tableLocation,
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

// The server releases a user's locks when it notices that one of their connections closed. Behind the proxies
// of the deployed environment it notices about 30 s later, so a session left by one case would release the
// locks taken in the next.
const noticeMs = /localhost/.test(process.env.ERD_BASE_URL ?? 'http://localhost:4200') ? 1_000 : 35_000;

test.afterEach(async ({ browser }) => {
  test.setTimeout(test.info().timeout + noticeMs);
  await Promise.all(browser.contexts().map(context => context.close()));
  await new Promise(resolve => setTimeout(resolve, noticeMs));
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
  // So is deleting it. The pause keeps GoJS from counting the click as part of the double click.
  const refusals = viewerSession.dialogs.length;
  await viewerSession.page.waitForTimeout(1000);
  await deleteTable(viewerSession.page, 'table1');

  await expect.poll(() => viewerSession.dialogs.slice(refusals).join(' | ')).toContain('view-only access');
  expect(await tableKeys(viewerSession.page)).toEqual(['table1']);
  await ownerSession.page.waitForTimeout(3000);
  expect(await tableKeys(ownerSession.page)).toEqual(['table1']);
});

test('CT-05 simultaneous edits to different tables are both kept', async ({ browser }) => {
  const project = await newProject('CT-05', ['table1', 'table2']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);

  await openTableEditor(ownerSession.page, 'table1');
  await openTableEditor(editorSession.page, 'table2');
  // Each save goes out at once, before the other one is received.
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

test('CT-08 a table being edited cannot be deleted by the other members', async ({ browser }) => {
  const project = await newProject('CT-08', ['table1', 'table2']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);
  await openTableEditor(editorSession.page, 'table1');
  await ownerSession.page.waitForTimeout(1000);

  await deleteTable(ownerSession.page, 'table1');

  await expect.poll(() => ownerSession.dialogs.join(' | ')).toContain('"table1" was not deleted');
  // Two clicks in a row would count as a double click, since both tables are brought to the same place.
  await ownerSession.page.waitForTimeout(1000);
  // A table nobody is editing can still be deleted, which also shows that Delete reaches the canvas.
  await deleteTable(ownerSession.page, 'table2');
  await expectTables(ownerSession.page, ['table1']);
  await expectTables(editorSession.page, ['table1']);

  // The editor was not interrupted and can save.
  await renameOpenTable(editorSession.page, 'customers');
  await expectTables(ownerSession.page, ['customers']);
  expect(editorSession.dialogs).toEqual([]);
});

test('CT-09 a table deleted by one member while another moves it stays deleted for everyone', async ({ browser }) => {
  const project = await newProject('CT-09', ['table1', 'table2']);
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);
  const before = await tableLocation(ownerSession.page, 'table1');

  // The move is held for 1.5 s, so the deletion reaches the server first.
  await dragTable(ownerSession.page, 'table1', 120, 80);
  expect(await tableLocation(ownerSession.page, 'table1')).not.toEqual(before);
  await deleteTable(editorSession.page, 'table1');

  await expectTables(editorSession.page, ['table2']);
  await expectTables(ownerSession.page, ['table2']);
  // Long enough for the move to be sent, if it still were.
  await ownerSession.page.waitForTimeout(3000);
  expect(await tableKeys(ownerSession.page)).toEqual(['table2']);
  expect(await tableKeys(editorSession.page)).toEqual(['table2']);
  await reopen(ownerSession.page, project);
  await expectTables(ownerSession.page, ['table2']);
});

test('CT-10 a table added by one member reaches the others without the delay that moves have', async ({ browser }) => {
  const project = await newProject('CT-10');
  const ownerSession = await openSession(browser, owner, project);
  const editorSession = await openSession(browser, editor, project);

  const editorSees = timeWhenTableAppears(editorSession.page, 'table1');
  const clickedAt = await addTable(ownerSession.page);

  const latency = (await editorSees) - clickedAt;
  test.info().annotations.push({ type: 'latency-ms editor', description: String(latency) });
  expect(latency).toBeLessThan(1000);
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
