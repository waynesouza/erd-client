# Spec: Client changes from the post-defense review (erd-client)

| | |
|---|---|
| **Status** | Proposed |
| **Date** | 2026-12-02 |
| **Project** | `erd-client`. The server side is in `erd-core/docs/specs/collaborative-editing-consistency.md`. |
| **Origin** | Post-defense review of the monograph by Prof. Valadão: V1.3 (decision D2), A.7 (decision D4) and A.2, A.3, A.4 (decision D5) |

## 1. Summary

| # | Change | Review item | Priority | Depends on erd-core |
|---|---|---|---|---|
| K1 | Remove the registration screen | V1.3, D2 | Required | No |
| K2 | Send discrete actions at once; keep the 1.5 s debounce only for dragging | A.7, D4 | Required | No |
| K3 | Send created and updated elements apart, replay with the same rule, close the editor of a table deleted meanwhile | A.4 | Required | **C1** |
| K4 | Check locks before deleting tables and before creating or removing relationships | A.2 | Required | No |
| K5 | Handle the release of the user's own lock, renew it while the editor is open, and claim it again before saving | A.3 | Required | **C2, C3** |
| K6 | Revert the elements the server rejected | A.2, A.3 | Required (C4 decided on 2026-12-02) | **C4** |

Suggested PRs: one for K1, one for K2, one for K4, and one for K3, K5 and K6 after the server ships C1 to C4.

The server runs as a single instance, with no horizontal scaling. The lock and patch rules of the companion
spec rely on that, and nothing on the client changes because of it.

Out of scope:
- **D3:** the lock notification stays in English, like the rest of the interface. The name "Usuario" in
  Figure 28 is test data: register the test user as "Usuário" before capturing the figure again.
- **A.7:** the broadcast of the whole diagram stays (Limitations and Future Work).

## 2. K1: remove the registration screen (D2)

The monograph states that accounts are created only through the API (`POST /api/user`, as the Playwright
support code and the documented `curl` do). The `/register` route still exists.

- Delete `src/app/component/register/` (component, template, styles and spec).
- Remove the route from `app-routing.module.ts` and the declaration from `app.module.ts`.
- Remove `model/register.model.ts` and `AuthService.register`, with its cases in `auth.service.spec.ts`.
  Keep the backend endpoint.
- Rename `AppComponent.isLoginOrRegister()` to `isLoginRoute()` and `SideBarComponent.isLoginOrRegisterRoute()`
  to `isLoginRoute()`; update `app.component.html` and both specs (they iterate over `/login` and `/register`).
- **Add a wildcard route** (`{ path: '**', redirectTo: '' }`). There is none today, and an old `/register` link
  would otherwise hit a router error. The empty path already redirects to `/diagram`, which sends anonymous
  users to the login.

## 3. K2: send discrete actions at once (D4)

Today every change goes through `changeSubject.pipe(debounceTime(1500))` (`diagram.component.ts`, in
`ngOnInit`), fed by the GoJS `Modified` event (`onDiagramModified`). The 1.5 s delay is 97.9% of the
perceived latency measured locally (review A.9) and only helps while a table is being dragged.

- Add `private immediateSaveRequested = false` and a constant `SAVE_DEBOUNCE_MS = 1500`.
- Replace `debounceTime(1500)` with
  `debounce(() => this.immediateSaveRequested ? timer(0) : timer(SAVE_DEBOUNCE_MS))`. The duration is chosen
  for each emission. The `Modified` event that follows a model replacement therefore also goes out at once
  while the flag is set, even if it arrives after the action asked for an immediate save.
- Add `requestImmediateSave()`, which sets the flag and emits, and call it at the end of: `addEntity`,
  `handleSave`, `handleRemove`, `createRelationship` (both relationship paths end there),
  `removeRelationship` and the N:N creation.
- `sendToServer()` clears the flag.
- Dragging still reaches `onDiagramModified` only and keeps the debounce.

A patch may now be sent twice (immediately, then by a pending debounced emission) before the server
answers. That is harmless: with K3 a repeated creation is treated as an update, and an update with the same
values changes nothing.

Tests (`diagram.component.spec.ts`, `fakeAsync`): every discrete action is published after `tick(0)`; a move
is published only after `tick(1500)`; a move followed by an action goes out at once.

## 4. K3: created and updated elements (A.4, needs erd-core C1)

`diagram/diagram-patch.ts`:

- `DiagramPatch` becomes `{ createdNodes, updatedNodes, removedNodeIds, createdLinks, updatedLinks, removedLinkIds }`.
- `diffDiagram(base, local)`: elements whose id is not in `base` are **created**; elements in `base` whose
  canonical form changed are **updated**. Removed ids and elements without an id are handled as today.
- `applyDiagramPatch(state, patch)` (the replay on a newer server state) follows the server rules:
  - updates apply only to ids present in `state`;
  - creations append new ids;
  - links whose `from` or `to` key is not a node key are dropped.

  This is the fix for the "resurrection" in A.4. Today `mergeById` appends every upsert it does not know.
- `isEmptyPatch` checks the six lists. `sendToServer` publishes them with `projectId` and `baseRevision`.

`diagram.component.ts`, in `receiveMessageAndRemakeDiagram`: if the editor is open
(`isEntityEditorModalOpen`) on a table missing from the merged state, close it as `leaveReplacedDiagram`
does, and tell the user that another collaborator deleted the table.

Tests (`diagram-patch.spec.ts`): a moved table deleted on the server stays deleted after the replay; a table
created locally survives; a changed link whose table was deleted is dropped; `diffDiagram` splits created from
updated. In `diagram.component.spec.ts`: the editor closes when its table disappears.

## 5. K4: check locks before structural changes (A.2)

Only the entity editor checks locks today (`showTableEditorModal` → `checkEditConflict`). Add the same check,
through `collaborationService.isEntityLockedByOtherUser(id)`, to:

| Action | Where | Blocked when |
|---|---|---|
| Delete a table | `diagram-renderer.service.ts`, `commandHandler.deleteSelection` → `handleRemove` | the table is locked by someone else, **or** any table that would lose its foreign key column to the deleted table (`<key>_id`) is |
| Create a 1:1 or 1:N relationship | `createOneToOneOrOneToManyRelationship` | the source table, which receives the foreign key column (the link's `from`), is locked by someone else |
| Create an N:N relationship | `createManyToManyRelationship` | never: the new associative table holds the keys and the two tables do not change |
| Remove a relationship | `removeRelationship` | any table that would lose a foreign key column, or the removed associative table, is locked by someone else |

When something is blocked, nothing changes and the user sees why. Reuse the message built in
`showTableEditorModal` (who holds the lock and since when), with the reason, for example "the foreign key
column would be added to `orders`, which Ana is editing". For a multi-selection delete, delete what is
allowed and list what was skipped.

Tests (`diagram.component.spec.ts`): each blocked case leaves `entities` and `relationships` unchanged and
shows the message; the same actions on tables locked by the user, or not locked, still work.

## 6. K5: the user's own lock (A.3, needs erd-core C2 and C3)

- **Read the reason.** In `CollaborationService.processCollaborationMessage`, `ENTITY_UNLOCKED` messages
  about the user's own locks are ignored today. Keep ignoring `reason: "USER"` (the user released the lock),
  but emit `ownLockLost$` with `{ entityId, reason }` for `EXPIRED`, `DISCONNECTED` and `IMPORT`.
- **React in the editor.** `DiagramComponent` subscribes to `ownLockLost$`. If the editor is open on that
  table:
  - `IMPORT`: nothing new; the revision change already closes the editor (`leaveReplacedDiagram`);
  - `EXPIRED` or `DISCONNECTED`: keep the editor open, warn that the lock was lost, and leave saving to the
    claim before saving below.
- **Renew while editing.** While `isEntityEditorModalOpen`, call
  `collaborationService.lockEntity(selectedEntity.id, projectId)` every 2 minutes (`LOCK_RENEW_MS = 120000`,
  below the server's 5-minute limit). The server renews the lock (C3). Stop when the editor closes or the
  component is destroyed.
- **Keep the open editor up to date.** The editor works on the copy of the table it opened with
  (`selectedEntity`). A server state applied an instant before the lock was taken (erd-core spec, section 6)
  can change that table after the editor opens. In `receiveMessageAndRemakeDiagram`, if the editor is open on
  a table whose server version differs from that copy in anything but `location`, reload the copy when the
  user has not changed it yet; otherwise keep the user's changes and warn that the table changed meanwhile.
- **Claim before saving.** `handleSave` calls `lockEntity` first and saves only on success. If another user
  holds the lock now, nothing is saved, the user is told who holds it, and the editor stays open, so the
  changes can be copied. This answers the scenario of the review: A no longer overwrites B after an expired
  lock.

Tests: `collaboration.service.spec.ts` (each reason; own `USER` still ignored); `diagram.component.spec.ts`
(renewal ticks every 2 minutes while open and stops on close; save with the lock regained; save refused when
another user holds it; warning on `EXPIRED`; editor copy reloaded when untouched, and warning when the user had
already changed it).

## 7. K6: revert rejected elements (needs erd-core C4)

- Handle `PATCH_REJECTED` in `processCollaborationMessage` when `payload.userEmail` is the current user;
  emit `patchRejected$` with `nodeIds` and `linkIds`.
- In `DiagramComponent`, replace those elements with their copies in `baseState` (or drop them when absent),
  remake the diagram and tell the user they were being edited by someone else.
- Order does not matter: if the server state arrives first, `baseState` already holds the accepted version;
  if the rejection arrives first, the local copy equals the old base, so no pending change is left to replay.

## 8. End-to-end tests (Playwright)

Add cases to `e2e/tests/collaboration.spec.ts` (each becomes a system test case, CT-08 onwards, in the
monograph):

- Deleting a table another member is editing is refused (K4).
- A table deleted by one member while another moves it stays deleted for everyone (K3 and C1).
- A table created by the Owner appears to the Editor without the debounce delay (K2): assert it arrives
  well under the previous 1.5 s.

Run the existing suite against the local stack and Render: `ERD_BASE_URL=... npx playwright test`.

## 9. Impact on the monograph

- **K1:** the statement that registration exists only through the API stays true; Table 7 (front-end coverage)
  loses the `app/component/register` row.
- **K2:** latency results change (CT-01 and the perceived latency table). They will be measured again in the
  last phase, as planned.
- **K3 to K6:** the concurrency strategy and the discussion of A.2 to A.4 describe the new behavior; new CT
  cases in the system test script.
- Test counts, coverage and the Stryker run: last phase.

## 10. Acceptance criteria

- [ ] `/register` no longer exists, and unknown paths redirect instead of failing.
- [ ] Discrete actions reach the other collaborators without the 1.5 s delay; dragging is still debounced.
- [ ] A table deleted by one collaborator is not brought back by another's pending change.
- [ ] Tables and relationships locked by someone else cannot be deleted or changed structurally from the UI.
- [ ] The lock owner is warned when the lock is lost, the lock is renewed while the editor is open, and a save
      never overwrites a table another user has locked meanwhile.
- [ ] Elements the server rejects are reverted, and the user is told who is editing them.
- [ ] `npm run test:ci` passes with 100% coverage; the Playwright suite, with the new cases, passes locally and
      on Render.
