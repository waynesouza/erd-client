import { Component, Input, OnDestroy, OnInit, ViewChild, ElementRef } from '@angular/core';
import * as go from 'gojs';
import { Client } from '@stomp/stompjs';
import { DiagramRendererService, DiagramRenderHost, LockVisual } from './diagram-renderer.service';
import { StompClientFactory } from './stomp-client.factory';
import {
  applyDiagramPatch, DiagramState, diffDiagram, isEmptyPatch, isSameStructure, revertElements,
  snapshotDiagram
} from './diagram-patch';
import { DiagramService } from '../service/diagram.service';
import { DiagramModel } from '../model/diagram.model';
import { EntityModel, Location } from '../model/entity.model';
import { SharedService } from '../service/shared.service';
import { IntermediaryEntityModel } from '../model/intermediary-entity.model';
import { AttributeModel } from '../model/attribute.model';
import { LinkDataModel } from '../model/link-data.model';
import { DataType } from '../model/enum/datatype.enum';
import { DdlService, ImportDdlResponse } from '../service/ddl.service';
import {
  CollaborationService, EntityLock, CollaborationMessage, OwnLockLost, PatchRejection
} from '../service/collaboration.service';
import { ProjectService } from '../service/project.service';
import { Project } from '../model/project.model';
import { StorageService } from '../service/storage.service';
import { AuthResponseModel } from '../model/auth-response.model';
import { environment } from '../../environments/environment';
import { EMPTY, interval, of, Subject, Subscription, timer } from 'rxjs';
import { catchError, debounce, exhaustMap } from 'rxjs/operators';

// An alert does not scroll, so a long list of import warnings is cut short.
const MAX_LISTED_IMPORT_WARNINGS = 10;

// Dragging changes the diagram all the time, so moves wait until it stops. Discrete actions do not.
const SAVE_DEBOUNCE_MS = 1500;

// Well below the 5 minutes after which the server drops a lock that nobody renewed.
const LOCK_RENEW_MS = 120000;

/** A table someone else is editing, and why that prevents an action. */
interface LockConflict {
  table: EntityModel;
  reason: string;
}

@Component({
  selector: 'app-diagram',
  templateUrl: './diagram.component.html',
  styleUrls: ['./diagram.component.css']
})
export class DiagramComponent implements OnInit, OnDestroy, DiagramRenderHost {

  @Input() entities: EntityModel[] = [];
  @Input() selectedProjectId: string = '';
  @ViewChild('fileInput') fileInput!: ElementRef<HTMLInputElement>;
  @ViewChild('diagramDiv') diagramDiv?: ElementRef<HTMLDivElement>;
  relationships: any[] = [];
  locations: Location[] = [];
  // The last state received from the server. Local changes are sent as a patch
  // against it, and replayed on top of every newer state that arrives.
  private baseState: DiagramState = { entities: [], relationships: [] };
  // The revision of baseState. The server increments it when it replaces the
  // whole diagram, and drops patches computed against an earlier one.
  private baseRevision: number | null = null;
  darkMode: boolean = false;
  showTableEditor: boolean = false;
  showLegend: boolean = false;
  selectedItem: any = null;
  selectedEntity: any = {};
  selectedRelationshipType: '1:1' | '1:N' | 'N:N' | null = null;
  selectedEntities: any[] = [];
  projectId: string = '';
  isEntityEditorModalOpen: boolean = false;

  // Collaboration properties
  currentProject: Project | null = null;
  currentUser: AuthResponseModel | null = null;
  userRole: string = 'NONE';
  canEdit: boolean = false;
  lockedEntities: EntityLock[] = [];

  // @ts-ignore
  public diagram: go.Diagram = null;

  private stompClient!: Client;
  private stompSubscriptions: any[] = [];
  private changeSubject = new Subject<void>();
  private autoSaveSubscription!: Subscription;
  private immediateSaveRequested = false;
  // Subscriptions to root-provided services: they outlive this component unless
  // torn down here, and a leaked one keeps a destroyed instance rebuilding the
  // diagram over the live instance's div.
  private serviceSubscriptions = new Subscription();
  private isUpdatingFromServer = false;

  // The table as it was when its editor opened. The editor changes a copy of it
  // (selectedEntity), so nothing reaches the diagram before it is saved.
  private openedEntity: any = {};
  private lockRenewal = Subscription.EMPTY;
  private saveClaim = Subscription.EMPTY;

  constructor(
    private diagramService: DiagramService,
    private sharedService: SharedService,
    private ddlService: DdlService,
    private collaborationService: CollaborationService,
    private projectService: ProjectService,
    private storageService: StorageService,
    private diagramRenderer: DiagramRendererService,
    private stompClientFactory: StompClientFactory
  ) {
    this.currentUser = this.storageService.getUser();
  }

  ngOnInit(): void {
    // WebSocket configuration using @stomp/stompjs
    this.stompClient = this.stompClientFactory.create(environment.wsUrl);

    this.stompClient.onConnect = (frame: any) => {
      console.log('Connected: ' + frame);
      if (this.projectId) {
        this.subscribeToProjectTopics(this.projectId);
      }
    };

    this.stompClient.onStompError = (frame: any) => {
      console.error('Broker reported error: ' + frame.headers['message']);
      console.error('Additional details: ' + frame.body);
    };

    this.stompClient.activate();

    // Monitor project changes and load data with permissions
    this.serviceSubscriptions.add(this.sharedService.currentProjectId.subscribe((projectId: any) => {
      if (projectId) {
        this.projectId = projectId;
        this.loadProjectData(projectId);
        this.loadDiagramData(projectId);
        if (this.stompClient && this.stompClient.connected) {
          this.subscribeToProjectTopics(projectId);
        }
      } else {
        this.clearProjectData();
      }
    }));

    // Monitor entity locks and update diagram in real time
    this.serviceSubscriptions.add(this.collaborationService.lockedEntities$.subscribe((locks: EntityLock[]) => {
      console.log('Locks updated via WebSocket:', locks);
      this.lockedEntities = locks;
      // Update diagram immediately when locks change
      setTimeout(() => {
        this.updateDiagramLockStates();
        this.refreshDiagramBindings();
      }, 100);
    }));

    this.serviceSubscriptions.add(
      this.collaborationService.ownLockLost$.subscribe((lost: OwnLockLost) => this.handleOwnLockLost(lost))
    );

    this.serviceSubscriptions.add(
      this.collaborationService.patchRejected$.subscribe((rejection: PatchRejection) => this.revertRejected(rejection))
    );

    this.autoSaveSubscription = this.changeSubject.pipe(
      debounce(() => timer(this.immediateSaveRequested ? 0 : SAVE_DEBOUNCE_MS))
    ).subscribe(() => this.sendToServer());
  }

  private subscribeToProjectTopics(projectId: string): void {
    this.stompSubscriptions.forEach(sub => sub.unsubscribe());
    this.stompSubscriptions = [];

    const diagramSub = this.stompClient.subscribe(
      `/topic/diagram/${projectId}`,
      (message: any) => {
        console.log('Received diagram update:', message);
        this.receiveMessageAndRemakeDiagram(message);
      }
    );

    const collabSub = this.stompClient.subscribe(
      `/topic/collaboration/${projectId}`,
      (message: any) => {
        const collaborationMessage: CollaborationMessage = JSON.parse(message.body);
        this.collaborationService.processCollaborationMessage(collaborationMessage);
      }
    );

    this.stompSubscriptions.push(diagramSub, collabSub);
  }

  private loadProjectData(projectId: string): void {
    this.projectService.getProjectById(projectId).subscribe({
      next: (project: Project) => {
        this.currentProject = project;
        this.userRole = this.collaborationService.getCurrentUserRole(project.usersDto);
        this.canEdit = this.collaborationService.canEditDiagram(project.usersDto);

        console.log('User role in project:', this.userRole);
        console.log('Can edit diagram:', this.canEdit);

        // First clear orphaned locks of the current user
        this.collaborationService.clearUserLocks().subscribe({
          next: () => {
            console.log('User locks cleared successfully');
            // Then load existing project locks
            this.loadProjectLocks(projectId);
          },
          error: (error: any) => {
            console.warn('Error clearing user locks:', error);
            // Continue even if you can't clear
            this.loadProjectLocks(projectId);
          }
        });
      },
      error: (error: any) => {
        console.error('Error loading project data:', error);
        this.currentProject = null;
        this.userRole = 'NONE';
        this.canEdit = false;
      }
    });
  }

  private loadProjectLocks(projectId: string): void {
    this.collaborationService.getProjectLocks(projectId).subscribe({
      next: (locks: EntityLock[]) => {
        console.log('Loaded project locks:', locks);
        this.lockedEntities = locks;
        this.updateDiagramLockStates();
      },
      error: (error: any) => {
        console.error('Error loading project locks:', error);
      }
    });
  }

  private clearProjectData(): void {
    this.currentProject = null;
    this.userRole = 'NONE';
    this.canEdit = false;
    this.collaborationService.clearProjectLocks();
  }

  private updateDiagramLockStates(): void {
    if (!this.diagram) return;

    this.diagramRenderer.applyLockStyling(this.diagram, this);
  }

  /**
   * Decides how one entity should look given its lock state. Pure - the
   * renderer only copies these values onto GoJS objects.
   */
  resolveLockVisual(entityId: string): LockVisual {
    const isLocked = this.collaborationService.isEntityLockedByOtherUser(entityId);
    const isLockedByMe = this.collaborationService.isEntityLockedByCurrentUser(entityId);
    const lockInfo = this.lockedEntities.find(lock => lock.entityId === entityId);

    if (isLocked && lockInfo) {
      // Entity locked by another user - locked look
      return {
        opacity: 0.7,
        stroke: '#dc2626', // Red for blocked
        strokeWidth: 3,
        dash: [8, 4], // Dotted line
        cursor: 'not-allowed',
        tooltipText: this.buildLockTooltipText(lockInfo, false),
        isOwnLock: false
      };
    }

    if (isLockedByMe && lockInfo) {
      // Entity locked by current user - edit view
      return {
        opacity: 1.0,
        stroke: '#10b981', // Green for editing
        strokeWidth: 3,
        dash: null, // Solid line
        cursor: 'pointer',
        tooltipText: this.buildLockTooltipText(lockInfo, true),
        isOwnLock: true
      };
    }

    // Available entity
    return {
      opacity: 1.0,
      stroke: this.darkMode ? '#4b5563' : '#e5e7eb',
      strokeWidth: 1,
      dash: null,
      cursor: 'pointer',
      tooltipText: null,
      isOwnLock: false
    };
  }

  buildLockTooltipText(lockInfo: EntityLock, isOwnLock: boolean): string {
    return isOwnLock
      ? `🔓 You are editing this entity\nLocked at: ${new Date(lockInfo.lockedAt).toLocaleString()}`
      : `🔒 Being edited by: ${lockInfo.userName}\nLocked at: ${new Date(lockInfo.lockedAt).toLocaleString()}`;
  }

  private loadDiagramData(projectId: string): void {
    this.diagramService.getDiagram(projectId).subscribe({
      next: (diagramData: DiagramModel) => {
        console.log('Received diagram data:', diagramData);
        if (diagramData && diagramData.nodeDataArray) {
          this.locations = diagramData.nodeDataArray.map((entity: EntityModel) => {
            return { x: Number(entity.location?.x || 0), y: Number(entity.location?.y || 0) };
          });
          this.entities = diagramData.nodeDataArray;
          this.relationships = diagramData.linkDataArray || [];
          this.baseState = snapshotDiagram(this.entities, this.relationships);
          this.baseRevision = diagramData.revision ?? null;
          this.setupDiagram();
        } else {
          console.error('Invalid diagram data received:', diagramData);
          this.setupEmptyDiagram();
        }
      },
      error: (error) => {
        console.error('Error loading diagram:', error);
        this.setupEmptyDiagram();
      }
    });
  }

  private setupDiagram(): void {
    this.isUpdatingFromServer = true;
    this.initializeDiagram();
    if (this.entities.length > 0 || this.relationships.length > 0) {
      this.remakeDiagram();
    }
    this.isUpdatingFromServer = false;
  }

  private setupEmptyDiagram(): void {
    this.entities = [];
    this.relationships = [];
    this.locations = [];
    this.baseState = { entities: [], relationships: [] };
    this.baseRevision = null;
    this.initializeDiagram();
  }

  ngOnDestroy(): void {
    this.serviceSubscriptions.unsubscribe();
    this.lockRenewal.unsubscribe();
    this.saveClaim.unsubscribe();
    this.autoSaveSubscription?.unsubscribe();
    this.changeSubject.complete();
    this.stompSubscriptions.forEach(sub => sub.unsubscribe());
    if (this.diagram) {
      this.diagram.div = null;
      // @ts-ignore
      this.diagram = null;
    }
    if (this.stompClient) {
      this.stompClient.deactivate().then();
    }
  }

  private initializeDiagram(): void {
    if (this.diagram) {
      this.diagram.div = null;
      // @ts-ignore
      this.diagram = null;
    }

    // This instance's own div, never whatever `myDiagramDiv` resolves to in the
    // document: a stale instance would otherwise build its diagram on the live
    // one's element.
    const div = this.diagramDiv?.nativeElement ?? document.getElementById('myDiagramDiv');
    if (!div) {
      console.error('Cannot initialize diagram: #myDiagramDiv is not in the DOM');
      return;
    }

    // GoJS refuses a div that still has a Diagram attached, so release it first.
    const attached = go.Diagram.fromDiv(div);
    if (attached) {
      attached.div = null;
    }

    this.diagram = this.diagramRenderer.create(div as HTMLDivElement, this);
    this.diagram.model = new go.GraphLinksModel({nodeDataArray: this.entities});
  }

  // ---------------------------------------------------------------------------
  // Values consumed by the GoJS templates (DiagramRenderHost).
  // Each is a pure function of component state so that the presentation rules
  // stay unit-testable while only the GoJS wiring lives in the renderer.
  // ---------------------------------------------------------------------------

  getDataTypeColor(dataType: string): string {
    const colorMap: { [key: string]: string } = {
      'INTEGER': '#3b82f6', 'BIGINT': '#3b82f6', 'DECIMAL': '#3b82f6', 'NUMERIC': '#3b82f6',
      'VARCHAR': '#10b981', 'CHAR': '#10b981', 'TEXT': '#10b981',
      'BOOLEAN': '#8b5cf6',
      'DATE': '#f59e0b', 'DATETIME': '#f59e0b', 'TIMESTAMP': '#f59e0b', 'TIME': '#f59e0b',
      'UUID': '#6b7280'
    };
    return colorMap[dataType] || '#9ca3af';
  }

  buildAttributeTooltip(attribute: any): string {
    const constraints = [];
    if (attribute.pk) constraints.push('Primary Key');
    if (attribute.fk) constraints.push('Foreign Key');
    if (attribute.unique && !attribute.pk) constraints.push('Unique');
    if (attribute.autoIncrement) constraints.push('Auto Increment');
    if (attribute.notNull) constraints.push('Not Null');

    const constraintText = constraints.length > 0 ? constraints.join(', ') : 'No constraints';
    return `${attribute.name}\nType: ${attribute.type}\nConstraints: ${constraintText}`;
  }

  getAttributeFont(pk: boolean): string {
    return pk ? "bold 14px Inter, system-ui, sans-serif" : "14px Inter, system-ui, sans-serif";
  }

  getPkLabel(pk: boolean): string {
    return pk ? "PK" : "";
  }

  getPrimaryTextStroke(): string {
    return this.darkMode ? "#f3f4f6" : "#1f2937";
  }

  getSecondaryTextStroke(): string {
    return this.darkMode ? "#9ca3af" : "#6b7280";
  }

  getNodeFill(): string {
    return this.darkMode ? "#374151" : "white";
  }

  getNodeStroke(): string {
    return this.darkMode ? "#4b5563" : "#e5e7eb";
  }

  getHeaderBackground(): string {
    return this.darkMode ? "#1f2937" : "#f3f4f6";
  }

  getLinkStroke(): string {
    return this.darkMode ? "#4b5563" : "#6b7280";
  }

  isEntityLocked(entityId: string): boolean {
    return this.lockedEntities.some(lock => lock.entityId === entityId);
  }

  getLockIcon(entityId: string): string {
    return this.collaborationService.isEntityLockedByCurrentUser(entityId) ? "🔓" : "🔒";
  }

  getLockStrokeColor(entityId: string): string {
    return this.collaborationService.isEntityLockedByCurrentUser(entityId) ? "#10b981" : "#dc2626";
  }

  getLockUserLabel(entityId: string): string {
    const lockInfo = this.lockedEntities.find(lock => lock.entityId === entityId);
    if (!lockInfo) return "";

    const isLockedByMe = this.collaborationService.isEntityLockedByCurrentUser(entityId);
    return isLockedByMe ? "You" : this.getFirstName(lockInfo.userName);
  }

  onDiagramModified(): void {
    if (!this.isUpdatingFromServer && this.projectId) {
      this.changeSubject.next();
      this.diagram.isModified = false;
    }
  }

  // For discrete actions: what they change is sent without the delay moves have.
  // The flag holds until the changes are sent, so the GoJS events that follow the
  // action do not bring the delay back.
  private requestImmediateSave(): void {
    this.immediateSaveRequested = true;
    this.changeSubject.next();
  }

  toggleDarkMode(): void {
    this.darkMode = !this.darkMode;
  }

  addEntity(): void {
    if (!this.canEdit) {
      this.showPermissionDeniedMessage();
      return;
    }

    if (!this.diagram) {
      this.initializeDiagram();
    }

    const newEntity: EntityModel = {
      id: crypto.randomUUID(),
      key: `table${this.entities.length + 1}`,
      items: [],
      location: { x: Math.random() * 400, y: Math.random() * 400 }
    };

    this.entities.push(newEntity);
    this.diagram.model = new go.GraphLinksModel({
      nodeDataArray: this.entities,
      linkDataArray: this.relationships
    });
    this.requestImmediateSave();
  }

  // Entity editor
  showTableEditorModal(entity: any): void {
    // Guard: user must have edit permission
    if (!this.canEdit) {
      this.showPermissionDeniedMessage();
      return;
    }

    // Check if the entity is not being edited by another user
    const conflict = this.collaborationService.checkEditConflict(entity.id);
    if (!conflict.canEdit) {
      alert(conflict.message + this.describeLocks([entity]));
      return;
    }

    // Try to lock the entity for editing
    this.collaborationService.lockEntity(entity.id, this.projectId).subscribe({
      next: (lock: EntityLock) => {
        console.log('Entity locked successfully:', lock);
        this.openEditorOf(entity);
      },
      error: (error: any) => {
        console.error('Error locking entity:', error);
        this.handleLockFailure(entity);
      }
    });
  }

  // The lock may have been lost while the editor was open, so it is claimed again
  // and the table is only saved by whoever holds it.
  handleSave(entity: any): void {
    this.showTableEditor = false;
    this.saveClaim.unsubscribe();
    this.saveClaim = this.collaborationService.lockEntity(entity.id, this.projectId).subscribe({
      next: () => this.saveEntity(entity),
      error: (error: any) => {
        console.error('Error claiming the lock before saving:', error);
        this.explainRefusedSave(this.openedEntity);
      }
    });
  }

  private saveEntity(entity: EntityModel): void {
    const index: number = this.entities.findIndex((e: EntityModel) : boolean => e.id === entity.id);
    if (index === -1) {
      this.closeEditorOfDeletedTable(this.openedEntity);
      return;
    }

    const oldKey: string = this.entities[index].key;
    const newKey = entity.key;

    // The table may have been moved while it was being edited.
    this.entities[index] = { ...entity, location: this.entities[index].location };

    this.relationships.forEach((relationship): void => {
      if (relationship.from === oldKey) {
        relationship.from = newKey;
      }
      if (relationship.to === oldKey) {
        relationship.to = newKey;
      }
    });

    this.diagram.model = new go.GraphLinksModel( {
      nodeDataArray: this.entities,
      linkDataArray: this.relationships
    });
    this.requestImmediateSave();
    this.closeEntityEditorModal();
  }

  // The editor stays open, so the changes can be copied.
  private explainRefusedSave(table: EntityModel): void {
    // The message that announced the new lock may have been missed, as when the lock was lost in a
    // disconnection, so the locks are read again to tell who holds it.
    this.collaborationService.getProjectLocks(this.projectId).pipe(catchError(() => of([]))).subscribe(() => {
      const reason = this.collaborationService.isEntityLockedByOtherUser(table.id)
        ? `${this.getLockHolder(table.id)} is editing the table "${table.key}" now.`
        : `the lock of the table "${table.key}" could not be obtained. Please try again.`;
      alert(`Your changes were not saved: ${reason} They are still in the editor.${this.describeLocks([table])}`);
    });
  }

  handleRemove(id: string): void {
    this.removeSelection([id], []);
  }

  /** Deletes what no other user is editing and tells what was left out, and why. */
  removeSelection(nodeIds: string[], linkIds: string[]): void {
    if (!this.canEdit) {
      this.showPermissionDeniedMessage();
      return;
    }

    this.reportLockConflicts([
      ...nodeIds.flatMap(id => this.removeTable(id)),
      ...linkIds.flatMap(id => this.removeLink(id))
    ]);
  }

  // Removes the table unless that would change a table someone else is editing;
  // the conflicts it returns are then the reasons.
  private removeTable(id: string): LockConflict[] {
    this.showTableEditor = false;
    const removedEntity: EntityModel | undefined = this.entities.find((e: EntityModel) : boolean => e.id === id);

    if (removedEntity) {
      const conflicts = this.findTableRemovalConflicts(removedEntity);
      if (conflicts.length > 0) {
        return conflicts;
      }

      this.entities.forEach((entity: EntityModel) : void => {
        const fkIndex: number = entity.items.findIndex((item: AttributeModel) : boolean => item.name === `${removedEntity.key}_id`);
        if (fkIndex !== -1) {
          entity.items.splice(fkIndex, 1);
        }
      });
    }

    this.entities = this.entities.filter((e: EntityModel) : boolean => e.id !== id);
    // Links name their tables by key, not by id. Comparing them with the id left
    // links to the removed table behind, and the export could not resolve them.
    const removedKey = removedEntity?.key;
    this.relationships = this.relationships.filter(r => r.from !== removedKey && r.to !== removedKey);
    this.diagram.model = new go.GraphLinksModel({
      nodeDataArray: this.entities,
      linkDataArray: this.relationships
    });
    this.requestImmediateSave();
    return [];
  }

  private findTableRemovalConflicts(removed: EntityModel): LockConflict[] {
    const column = `${removed.key}_id`;
    return this.entities
      .filter(entity => entity.id === removed.id || entity.items.some(item => item.name === column))
      .filter(entity => this.collaborationService.isEntityLockedByOtherUser(entity.id))
      .map(entity => ({
        table: entity,
        reason: entity.id === removed.id
          ? `The table "${removed.key}" was not deleted: ${this.getLockHolder(entity.id)} is editing it.`
          : `The table "${removed.key}" was not deleted: the foreign key column "${column}" would be removed from `
            + `"${entity.key}", which ${this.getLockHolder(entity.id)} is editing.`
      }));
  }

  private reportLockConflicts(conflicts: LockConflict[]): void {
    if (conflicts.length > 0) {
      const tables = [...new Set(conflicts.map(conflict => conflict.table))];
      alert(conflicts.map(conflict => conflict.reason).join('\n') + this.describeLocks(tables));
    }
  }

  private getLockHolder(entityId: string): string {
    return this.lockedEntities.find(lock => lock.entityId === entityId)?.userName ?? 'another collaborator';
  }

  // Who holds the locks of the given tables and since when.
  private describeLocks(tables: EntityModel[]): string {
    const details = tables.flatMap(table => this.lockedEntities
      .filter(lock => lock.entityId === table.id)
      .map(lock => `\n\n📊 Entity: ${table.key}\n👤 Being edited by: ${lock.userName}\n⏰ Locked since: ${new Date(lock.lockedAt).toLocaleString()}`));
    return details.length === 0
      ? ''
      : `${details.join('')}\n\n💡 You can see the lock indicator (🔒) on the entity. Try again later when it's unlocked.`;
  }

  handleClose(): void {
    this.showTableEditor = false;
  }

  selectRelationshipType(type: '1:1' | '1:N' | 'N:N'): void {
    // Check if the user can edit the diagram
    if (!this.canEdit) {
      this.showPermissionDeniedMessage();
      return;
    }

    // If clicking the same type, deselect it
    if (this.selectedRelationshipType === type) {
      this.cancelRelationshipSelection();
      return;
    }

    this.selectedRelationshipType = type;
    this.selectedEntities = [];

    // Show user feedback
    console.log(`Relationship type '${type}' selected. Click on two tables to create relationship.`);
  }

  cancelRelationshipSelection(): void {
    this.selectedRelationshipType = null;
    this.selectedEntities = [];
    console.log('Relationship selection cancelled.');
  }

  // Improved entity click handler with better feedback
  entityClicked(entity: any): void {
    if (!this.selectedRelationshipType) {
      return;
    }

    const hasPrimaryKey: boolean = entity.items.some((item: AttributeModel) : boolean => item.pk);
    if (!hasPrimaryKey) {
      console.warn(`Entity '${entity.key}' does not have a primary key and cannot be part of a relationship.`);
      // Show user-friendly message
      this.showEntityValidationMessage(entity.key, 'This table needs a primary key to create relationships.');
      return;
    }

    // Check if entity is already selected
    if (this.selectedEntities.find(e => e.key === entity.key)) {
      console.log(`Entity '${entity.key}' is already selected for this relationship.`);
      return;
    }

    if (this.selectedRelationshipType && this.selectedEntities.length < 2) {
      this.selectedEntities.push(entity);
      console.log(`Selected entity '${entity.key}' for ${this.selectedRelationshipType} relationship (${this.selectedEntities.length}/2)`);
    }

    if (this.selectedEntities.length === 2) {
      this.createRelationshipFromSelection();
    }
  }

  private createRelationshipFromSelection(): void {
    if (!this.selectedRelationshipType || this.selectedEntities.length !== 2) {
      return;
    }

    const relationshipType = this.selectedRelationshipType;
    const sourceEntity = this.selectedEntities[0];
    const targetEntity = this.selectedEntities[1];

    console.log(`Creating ${relationshipType} relationship between '${sourceEntity.key}' and '${targetEntity.key}'`);

    if (relationshipType === 'N:N') {
      this.createManyToManyRelationship(sourceEntity, targetEntity);
    } else {
      this.createOneToOneOrOneToManyRelationship(sourceEntity, targetEntity, relationshipType);
    }

    // Reset selection
    this.cancelRelationshipSelection();
  }

  private createManyToManyRelationship(sourceEntity: any, targetEntity: any): void {
    const firstForeignKey: AttributeModel = {
      name: `${sourceEntity.key}_id`,
      // @ts-ignore
      type: sourceEntity.items.filter(item => item.pk)[0].type,
      pk: false,
      fk: true,
      unique: false,
      defaultValue: '',
      notNull: true,
      autoIncrement: false
    };

    const secondForeignKey: AttributeModel = {
      name: `${targetEntity.key}_id`,
      // @ts-ignore
      type: targetEntity.items.filter(item => item.pk)[0].type,
      pk: false,
      fk: true,
      unique: false,
      defaultValue: '',
      notNull: true,
      autoIncrement: false
    };

    // Every table needs a primary key to be edited, the join table included.
    const primaryKey: AttributeModel = {
      name: 'id',
      type: DataType.INTEGER,
      pk: true,
      fk: false,
      unique: false,
      defaultValue: '',
      notNull: true,
      autoIncrement: true
    };

    const newIntermediaryEntity: IntermediaryEntityModel = {
      id: crypto.randomUUID(),
      key: `${sourceEntity.key}_${targetEntity.key}`,
      items: [primaryKey, firstForeignKey, secondForeignKey],
      location: { x: Math.random() * 400, y: Math.random() * 400 },
      firstEntityId: sourceEntity.key,
      secondEntityId: targetEntity.key
    };

    this.entities.push(newIntermediaryEntity);

    // Both links start at the join table, which holds both foreign keys. The
    // first one used to start at the source entity, so the export looked for
    // the key in the wrong table.
    const firstLinkData: LinkDataModel = {
      id: crypto.randomUUID(),
      from: newIntermediaryEntity.key,
      to: sourceEntity.key,
      text: '1:N',
      toText: 1,
      fromColumn: firstForeignKey.name,
    };

    const secondLinkData: LinkDataModel = {
      id: crypto.randomUUID(),
      from: newIntermediaryEntity.key,
      to: targetEntity.key,
      text: '1:N',
      toText: 1,
      fromColumn: secondForeignKey.name,
    };

    this.createRelationship(firstLinkData);
    this.createRelationship(secondLinkData);
    this.remakeDiagram();
    this.requestImmediateSave();
  }

  private createOneToOneOrOneToManyRelationship(sourceEntity: any, targetEntity: any, relationshipType: '1:1' | '1:N'): void {
    if (this.collaborationService.isEntityLockedByOtherUser(sourceEntity.id)) {
      this.reportLockConflicts([{
        table: sourceEntity,
        reason: `The relationship was not created: the foreign key column "${targetEntity.key}_id" would be added to `
          + `"${sourceEntity.key}", which ${this.getLockHolder(sourceEntity.id)} is editing.`
      }]);
      return;
    }

    const foreignKeyAttribute: AttributeModel = {
      name: `${targetEntity.key}_id`,
      // @ts-ignore
      type: targetEntity.items.filter(item => item.pk)[0].type,
      pk: false,
      fk: true,
      unique: relationshipType === '1:1', // Unique constraint for 1:1 relationships
      defaultValue: '',
      notNull: true,
      autoIncrement: false
    };

    sourceEntity.items.push(foreignKeyAttribute);

    const linkData: LinkDataModel = {
      id: crypto.randomUUID(),
      from: sourceEntity.key,
      to: targetEntity.key,
      text: relationshipType,
      toText: 1,
      fromColumn: foreignKeyAttribute.name,
    };

    this.createRelationship(linkData);
  }

  private showEntityValidationMessage(entityKey: string, message: string): void {
    // This could be replaced with a more sophisticated notification system
    alert(`Entity '${entityKey}': ${message}`);
  }

  createRelationship(linkData: any): void {
    this.relationships.push(linkData);
    this.keepCurrentLocations();
    this.remakeDiagram();
    this.selectedEntities = [];
    this.requestImmediateSave();
  }

  // Tables may have been moved, added or removed since the last server state, and
  // remakeDiagram matches positions to tables by their order.
  private keepCurrentLocations(): void {
    this.locations = this.entities.map(entity => entity.location);
  }

  /**
   * Remove a relationship and all its dependencies (FKs and intermediary entities)
   * @param id - ID of the relationship to be removed
   */
  removeRelationship(id: string): void {
    this.removeSelection([], [id]);
  }

  // Removes the relationship unless that would change a table someone else is
  // editing; the conflicts it returns are then the reasons.
  private removeLink(id: string): LockConflict[] {
    console.log(`Removing relationship: ${id}`);

    const relationshipIndex: number = this.relationships.findIndex(r => r.id === id);
    if (relationshipIndex === -1) {
      console.warn(`Relationship with ID ${id} not found`);
      return [];
    }

    const relationshipToRemove = this.relationships[relationshipIndex];
    console.log(`Relationship found:`, relationshipToRemove);

    // The removal works on a copy of the diagram, which is only kept when no table
    // it changes is being edited by someone else.
    const { entities, relationships } = this;
    const copy = snapshotDiagram(entities, relationships);
    this.entities = copy.entities;
    this.relationships = copy.relationships;

    // Remove the relationship from the list
    this.relationships.splice(relationshipIndex, 1);

    // Process the removal based on the relationship type
    this.processRelationshipRemoval(relationshipToRemove);

    // Clean up orphaned intermediary entities (for N:N relationships)
    this.cleanupOrphanedIntermediaryEntities();

    const conflicts = this.findLinkRemovalConflicts(relationshipToRemove, entities, relationships);
    if (conflicts.length > 0) {
      this.entities = entities;
      this.relationships = relationships;
      return conflicts;
    }

    // Verify cleanup was successful
    this.verifyRelationshipRemoval(relationshipToRemove);

    // Update the diagram
    this.keepCurrentLocations();
    this.remakeDiagram();
    this.requestImmediateSave();

    console.log(`✅ Relationship ${id} removed successfully`);
    return [];
  }

  // The tables the removal changed or removed, among the ones someone else is editing.
  private findLinkRemovalConflicts(
    removed: LinkDataModel, entities: EntityModel[], relationships: LinkDataModel[]
  ): LockConflict[] {
    const changes = diffDiagram(
      snapshotDiagram(entities, relationships), snapshotDiagram(this.entities, this.relationships)
    );
    const changedIds = [...changes.updatedNodes.map(entity => entity.id), ...changes.removedNodeIds];
    return entities
      .filter(entity => changedIds.includes(entity.id))
      .filter(entity => this.collaborationService.isEntityLockedByOtherUser(entity.id))
      .map(entity => ({
        table: entity,
        reason: `The relationship between "${removed.from}" and "${removed.to}" was not removed: that would `
          + `${changes.removedNodeIds.includes(entity.id) ? 'remove the table' : 'remove a foreign key column from'} `
          + `"${entity.key}", which ${this.getLockHolder(entity.id)} is editing.`
      }));
  }

  /**
   * Process the removal of a relationship based on its type
   * @param relationship - Relationship to be processed
   */
  private processRelationshipRemoval(relationship: any): void {
    const relationshipType = relationship.text;

    switch (relationshipType) {
      case '1:1':
        this.removeOneToOneRelationship(relationship);
        break;
      case '1:N':
        this.removeOneToManyRelationship(relationship);
        break;
      case 'N:1':
        this.removeManyToOneRelationship(relationship);
        break;
      case 'N:N':
        this.removeManyToManyRelationship(relationship);
        break;
      default:
        console.warn(`⚠️ Unknown relationship type: ${relationshipType}`);
    }
  }

  /**
   * Remove foreign key of 1:1 relationship
   * @param relationship - 1:1 relationship to be removed
   */
  private removeOneToOneRelationship(relationship: any): void {
    console.log(`🔗 Removing 1:1 relationship between ${relationship.from} and ${relationship.to}`);

    // In 1:1 relationships, FK can be in either entity - check both directions
    const fromEntity = this.findEntityByKey(relationship.from);
    const toEntity = this.findEntityByKey(relationship.to);

    if (!fromEntity) {
      console.error(`❌ From entity not found: ${relationship.from}`);
      return;
    }

    if (!toEntity) {
      console.error(`❌ To entity not found: ${relationship.to}`);
      return;
    }

    // Try to remove FK from "from" entity that references "to" entity
    let fkRemoved = this.removeForeignKeyFromEntity(fromEntity, relationship.to);

    // If not found, try the reverse direction
    if (!fkRemoved) {
      fkRemoved = this.removeForeignKeyFromEntity(toEntity, relationship.from);
    }

    if (!fkRemoved) {
      console.warn(`⚠️ No FK found for 1:1 relationship between ${relationship.from} and ${relationship.to}`);
    }
  }

  /**
   * Remove foreign key of 1:N relationship
   * @param relationship - 1:N relationship to be removed
   */
  private removeOneToManyRelationship(relationship: any): void {
    console.log(`🔗 Removing 1:N relationship between ${relationship.from} and ${relationship.to}`);

    // In 1:N relationships, FK can be in either entity - check both directions
    const fromEntity = this.findEntityByKey(relationship.from);
    const toEntity = this.findEntityByKey(relationship.to);

    if (!fromEntity) {
      console.error(`❌ From entity not found: ${relationship.from}`);
      return;
    }

    if (!toEntity) {
      console.error(`❌ To entity not found: ${relationship.to}`);
      return;
    }

    // Try to remove FK from "from" entity that references "to" entity
    let fkRemoved = this.removeForeignKeyFromEntity(fromEntity, relationship.to);

    // If not found, try the reverse direction
    if (!fkRemoved) {
      fkRemoved = this.removeForeignKeyFromEntity(toEntity, relationship.from);
    }

    if (!fkRemoved) {
      console.warn(`⚠️ No FK found for 1:N relationship between ${relationship.from} and ${relationship.to}`);
    }
  }

  /**
   * Remove foreign key of N:1 relationship
   * @param relationship - N:1 relationship to be removed
   */
  private removeManyToOneRelationship(relationship: any): void {
    console.log(`🔗 Removing N:1 relationship between ${relationship.from} and ${relationship.to}`);

    // In N:1 relationships, the FK is always in the "from" entity (many side)
    const manyEntity = this.findEntityByKey(relationship.from);
    const oneEntity = this.findEntityByKey(relationship.to);

    if (!manyEntity) {
      console.error(`❌ Many entity not found: ${relationship.from}`);
      return;
    }

    if (!oneEntity) {
      console.error(`❌ One entity not found: ${relationship.to}`);
      return;
    }

    // Remove FK from "many" entity that references "one" entity
    console.log(`🔍 Looking for FK in ${manyEntity.key} that references ${oneEntity.key}`);

    // List all FKs in the many entity for debugging
    const allFKs = manyEntity.items.filter(item => item.fk === true);
    console.log(`📋 All FKs in ${manyEntity.key}:`, allFKs.map(fk => `${fk.name} (fk: ${fk.fk})`));

    const fkRemoved = this.removeForeignKeyFromEntity(manyEntity, relationship.to);

    if (!fkRemoved) {
      console.warn(`⚠️ No FK found for N:1 relationship between ${relationship.from} and ${relationship.to}`);
      // Try a more aggressive search
      console.log(`🔍 Trying aggressive FK search...`);
      for (let i = manyEntity.items.length - 1; i >= 0; i--) {
        const item = manyEntity.items[i];
        if (item.fk === true) {
          console.log(`🗑️ Force removing FK: ${item.name} from ${manyEntity.key} (aggressive cleanup)`);
          manyEntity.items.splice(i, 1);
          return;
        }
      }
    }
  }

  /**
   * Remove N:N relationship by cleaning up intermediary entities
   * @param relationship - N:N relationship to be removed
   */
  private removeManyToManyRelationship(relationship: any): void {
    console.log(`🔗 Removing N:N relationship between ${relationship.from} and ${relationship.to}`);

    // For N:N relationships, we need to check if either entity is an intermediary
    // and clean up appropriately
    const fromEntity = this.findEntityByKey(relationship.from);
    const toEntity = this.findEntityByKey(relationship.to);

    if (fromEntity && this.isIntermediaryEntity(fromEntity)) {
      console.log(`📊 ${relationship.from} is an intermediary entity - marking for cleanup`);
    }

    if (toEntity && this.isIntermediaryEntity(toEntity)) {
      console.log(`📊 ${relationship.to} is an intermediary entity - marking for cleanup`);
    }

    // The cleanup will happen in cleanupOrphanedIntermediaryEntities()
    console.log(`🔗 N:N relationship marked for cleanup - intermediary entities will be removed automatically`);
  }

  /**
   * Remove foreign key from entity that references another entity
   * @param entity - Entity to remove FK from
   * @param referencedEntityKey - Key of the referenced entity
   * @returns true if FK was found and removed, false otherwise
   */
  private removeForeignKeyFromEntity(entity: EntityModel, referencedEntityKey: string): boolean {
    console.log(`🔍 Searching for FK in ${entity.key} that references ${referencedEntityKey}`);

    // Find all foreign keys in the entity (items with fk: true)
    const foreignKeys = entity.items.filter(item => item.fk === true);
    console.log(`📋 Found ${foreignKeys.length} foreign keys in ${entity.key}:`, foreignKeys.map(fk => fk.name));

    if (foreignKeys.length === 0) {
      console.log(`⚠️ No foreign keys found in ${entity.key}`);
      return false;
    }

    // Look for FK that likely references the target entity by name pattern
    // Handle both singular and plural forms
    const entitySingular = this.getSingularForm(referencedEntityKey);
    console.log(`🔤 Entity forms: "${referencedEntityKey}" → singular: "${entitySingular}"`);

    const possibleFKNames = [
      `${referencedEntityKey}_id`,
      `${referencedEntityKey}Id`,
      `${referencedEntityKey.toLowerCase()}_id`,
      `${entitySingular}_id`,
      `${entitySingular}Id`,
      `${entitySingular.toLowerCase()}_id`,
      `id_${referencedEntityKey}`,
      `fk_${referencedEntityKey}`,
      `${referencedEntityKey.toUpperCase()}_ID`,
      `${entitySingular.toUpperCase()}_ID`
    ];

    // First, try exact matches with common naming patterns
    for (const fkName of possibleFKNames) {
      console.log(`🔍 Checking pattern: "${fkName}"`);
      const fkIndex = entity.items.findIndex(item =>
        item.fk === true && item.name.toLowerCase() === fkName.toLowerCase()
      );

      if (fkIndex !== -1) {
        const removedFK = entity.items.splice(fkIndex, 1)[0];
        console.log(`🗑️ FK removed by exact match: ${removedFK.name} from entity ${entity.key}`);
        return true;
      } else {
        // Debug: show what we're comparing
        const matchingNames = foreignKeys.filter(fk => fk.name.toLowerCase() === fkName.toLowerCase());
        /* istanbul ignore next -- unreachable: `foreignKeys` only contains items
           with fk === true, so a non-empty `matchingNames` would also have
           satisfied the identical findIndex predicate above and taken the `if`
           branch. This debug arm contradicts its own guard. Left in place
           because behaviour is deliberately not being changed. */
        if (matchingNames.length > 0) {
          console.log(`🔍 Found name match but not FK: ${matchingNames[0].name} (fk: ${matchingNames[0].fk})`);
        }
      }
    }

    // If exact match not found, search for any FK that contains the referenced entity name
    const relatedFKs = foreignKeys.filter(item => {
      const itemName = item.name.toLowerCase();
      const entityName = referencedEntityKey.toLowerCase();
      const singularName = entitySingular.toLowerCase();

      return itemName.includes(entityName) || itemName.includes(singularName);
    });

    if (relatedFKs.length > 0) {
      console.log(`🤔 Found ${relatedFKs.length} possible related FKs by name pattern:`, relatedFKs.map(fk => fk.name));
      // Remove the most likely match (shortest name that contains the reference)
      const fkToRemove = relatedFKs.sort((a, b) => a.name.length - b.name.length)[0];
      const fkIndex = entity.items.findIndex(item => item === fkToRemove);
      if (fkIndex !== -1) {
        entity.items.splice(fkIndex, 1);
        console.log(`🗑️ FK removed by name pattern: ${fkToRemove.name} from entity ${entity.key}`);
        return true;
      }
    }

    console.log(`⚠️ No FK found in ${entity.key} that references ${referencedEntityKey}`);
    return false;
  }

  /**
   * Search and remove related FK when the default search fails (deprecated - kept for compatibility)
   * @param entity - Entity to search for
   * @param referencedEntityKey - Key of the referenced entity
   */
  private findAndRemoveRelatedForeignKey(entity: EntityModel, referencedEntityKey: string): void {
    this.removeForeignKeyFromEntity(entity, referencedEntityKey);
  }

  /**
   * Remove orphaned intermediary entities (N:N relationships)
   */
  private cleanupOrphanedIntermediaryEntities(): void {
    console.log(`🧹 Cleaning up orphaned intermediary entities...`);

    const intermediaryEntities = this.entities.filter(entity =>
      this.isIntermediaryEntity(entity)
    );

    console.log(`📊 Found ${intermediaryEntities.length} intermediary entities for verification`);

    let removedCount = 0;
    const entitiesToRemove: string[] = [];

    for (const intermediaryEntity of intermediaryEntities) {
      const relatedRelationships = this.relationships.filter(rel =>
        rel.from === intermediaryEntity.key || rel.to === intermediaryEntity.key
      );

      console.log(`🔗 Intermediary entity ${intermediaryEntity.key} has ${relatedRelationships.length} relationships`);

      // If an intermediary entity has less than 2 relationships, it is orphaned
      if (relatedRelationships.length < 2) {
        console.log(`🗑️ Marking orphaned intermediary entity for removal: ${intermediaryEntity.key}`);
        entitiesToRemove.push(intermediaryEntity.key);
      }
    }

    // Remove marked entities and their relationships
    for (const entityKey of entitiesToRemove) {
      // Remove all relationships from this entity
      this.relationships = this.relationships.filter(rel =>
        rel.from !== entityKey && rel.to !== entityKey
      );

      // Remove the intermediary entity
      const entityIndex = this.entities.findIndex(e => e.key === entityKey);
      if (entityIndex !== -1) {
        this.entities.splice(entityIndex, 1);
        removedCount++;
        console.log(`✅ Intermediary entity ${entityKey} removed`);
      }
    }

    if (removedCount > 0) {
      console.log(`🧹 Cleanup completed: ${removedCount} orphaned intermediary entities removed`);
    } else {
      console.log(`✅ No orphaned intermediary entities found`);
    }
  }

  /**
   * Check if an entity is an intermediary entity (N:N)
   * @param entity - Entity to be checked
   * @returns true if it is an intermediary entity
   */
  private isIntermediaryEntity(entity: EntityModel): boolean {
    // Check if it is an IntermediaryEntityModel
    const intermediaryEntity = entity as IntermediaryEntityModel;
    if (intermediaryEntity.firstEntityId && intermediaryEntity.secondEntityId) {
      return true;
    }

    // Check if it follows the naming pattern of intermediary entities
    const hasUnderscore = entity.key.includes('_');
    if (!hasUnderscore) {
      return false;
    }

    // Check if all attributes are FKs (characteristic of intermediary entity)
    const allAttributesAreFKs = entity.items.length > 0 &&
      entity.items.every(item => item.fk === true);

    // Check if it has exactly 2 FKs (common pattern for N:N)
    const hasTwoFKs = entity.items.filter(item => item.fk === true).length === 2;

    return allAttributesAreFKs && hasTwoFKs;
  }

  /**
   * Verify that relationship removal was successful
   * @param relationship - The relationship that was removed
   */
  private verifyRelationshipRemoval(relationship: any): void {
    console.log(`🔍 Verifying removal of relationship between ${relationship.from} and ${relationship.to}`);

    const fromEntity = this.findEntityByKey(relationship.from);
    const toEntity = this.findEntityByKey(relationship.to);

    // Check for orphaned FKs that might reference the relationship
    if (fromEntity) {
      const remainingFKs = fromEntity.items.filter(item => item.fk === true);
      const orphanedFKs = remainingFKs.filter(item =>
        item.name.toLowerCase().includes(relationship.to.toLowerCase()) ||
        item.name.toLowerCase().includes(`${relationship.to.toLowerCase()}_id`)
      );

      if (orphanedFKs.length > 0) {
        console.warn(`⚠️ Found ${orphanedFKs.length} potentially orphaned FKs in ${fromEntity.key}:`,
          orphanedFKs.map(fk => fk.name));
      } else if (remainingFKs.length > 0) {
        console.log(`✅ ${fromEntity.key} has ${remainingFKs.length} remaining FKs (not related to removed relationship):`,
          remainingFKs.map(fk => fk.name));
      } else {
        console.log(`✅ ${fromEntity.key} has no remaining FKs`);
      }
    }

    if (toEntity) {
      const remainingFKs = toEntity.items.filter(item => item.fk === true);
      const orphanedFKs = remainingFKs.filter(item =>
        item.name.toLowerCase().includes(relationship.from.toLowerCase()) ||
        item.name.toLowerCase().includes(`${relationship.from.toLowerCase()}_id`)
      );

      if (orphanedFKs.length > 0) {
        console.warn(`⚠️ Found ${orphanedFKs.length} potentially orphaned FKs in ${toEntity.key}:`,
          orphanedFKs.map(fk => fk.name));
      } else if (remainingFKs.length > 0) {
        console.log(`✅ ${toEntity.key} has ${remainingFKs.length} remaining FKs (not related to removed relationship):`,
          remainingFKs.map(fk => fk.name));
      } else {
        console.log(`✅ ${toEntity.key} has no remaining FKs`);
      }
    }

    console.log(`✅ Relationship removal verification completed`);
  }

  /**
   * Get singular form of a word (simple implementation)
   * @param word - The word to convert to singular
   * @returns Singular form of the word
   */
  private getSingularForm(word: string): string {
    const lowerWord = word.toLowerCase();

    // Handle common plural patterns
    if (lowerWord.endsWith('ies')) {
      return word.slice(0, -3) + 'y';
    } else if (lowerWord.endsWith('es')) {
      return word.slice(0, -2);
    } else if (lowerWord.endsWith('s') && !lowerWord.endsWith('ss')) {
      return word.slice(0, -1);
    }

    // If no plural pattern found, return as-is
    return word;
  }

  /**
   * Find an entity by its key
   * @param key - Key of the entity
   * @returns Found entity or undefined
   */
  private findEntityByKey(key: string): EntityModel | undefined {
    return this.entities.find(entity => entity.key === key);
  }

  remakeDiagram(): void {
    if (!this.diagram) {
      this.initializeDiagram();
    }

    try {
      this.entities.forEach((entity: EntityModel, index: number): void => {
        if (this.locations[index]) {
          entity.location = this.locations[index];
        } else {
          entity.location = { x: Math.random() * 400, y: Math.random() * 400 };
        }
      });

      this.diagram.model = new go.GraphLinksModel({
        nodeDataArray: this.entities,
        linkDataArray: this.relationships
      });
    } catch (error) {
      console.error('Error remaking diagram:', error);
    }
  }

  receiveMessageAndRemakeDiagram(message: any): void {
    const data = JSON.parse(message.body);
    // Changes not yet acknowledged by the server would be lost by adopting its
    // state as is; they are replayed on top of it instead.
    const pending = diffDiagram(this.baseState, snapshotDiagram(this.entities, this.relationships));
    // A new revision means the whole diagram was replaced, as an import does.
    // The pending changes refer to the tables it removed, so replaying them
    // would bring those tables back; they are dropped instead. A diagram that
    // was never replaced is at revision 0.
    const revision: number | null = data.revision ?? null;
    const replaced = revision !== null && revision !== (this.baseRevision ?? 0);
    const discardsWork = replaced && (this.isEntityEditorModalOpen || !isEmptyPatch(pending));
    if (replaced) {
      this.leaveReplacedDiagram();
    }
    this.baseRevision = revision;
    const links = data.linkDataArray || [];
    this.baseState = snapshotDiagram(data.nodeDataArray, links);
    const serverState = snapshotDiagram(data.nodeDataArray, links);
    this.adoptState(replaced ? serverState : applyDiagramPatch(serverState, pending));
    if (discardsWork) {
      alert('The diagram was replaced by an imported script. Your unsaved changes were discarded.');
    }
    this.updateOpenEditor();
  }

  // Shows a state that comes from the server, so it is not sent back as a change.
  private adoptState(state: DiagramState): void {
    this.isUpdatingFromServer = true;
    this.locations = state.entities.map((entity: EntityModel) => ({ x: entity.location.x, y: entity.location.y }));
    this.entities = state.entities;
    this.relationships = state.relationships;
    this.remakeDiagram();
    this.isUpdatingFromServer = false;
  }

  // The table being edited may no longer exist, and the server has released its
  // lock, so the editors are closed without saving.
  private leaveReplacedDiagram(): void {
    this.endEditing();
    this.showTableEditor = false;
    this.cancelRelationshipSelection();
  }

  // The server left these elements as they were because someone else is editing
  // their tables, so this client takes them back too.
  private revertRejected({ nodeIds, linkIds }: PatchRejection): void {
    const local = snapshotDiagram(this.entities, this.relationships);
    const base = snapshotDiagram(this.baseState.entities, this.baseState.relationships);
    const reverted = revertElements(local, base, nodeIds, linkIds);
    // A patch may be sent twice before the server answers, and is then rejected twice.
    if (isEmptyPatch(diffDiagram(local, reverted))) {
      return;
    }

    const lockedByOther = (table: EntityModel): boolean => this.collaborationService.isEntityLockedByOtherUser(table.id);
    // A link is locked by the table it starts at, which holds the foreign key column.
    const linkTables = [...base.relationships, ...local.relationships]
      .filter(link => linkIds.includes(link.id))
      .map(link => link.from);
    const tables = base.entities.filter(table => nodeIds.includes(table.id)
      || (linkTables.includes(table.key) && lockedByOther(table)));

    this.adoptState(reverted);
    this.updateOpenEditor();
    alert([
      'Some of your changes were undone because other collaborators are editing these tables:',
      ...tables.map(table => `- "${table.key}": ${this.getLockHolder(table.id)} is editing it.`)
    ].join('\n') + this.describeLocks(tables));
  }

  // Entity editor modal
  openEntityEditorModal(): void {
    this.isEntityEditorModalOpen = true;
    console.log(this.isEntityEditorModalOpen);
    this.startLockRenewal();
  }

  private openEditorOf(entity: EntityModel): void {
    // The diagram may have been updated while the lock was being taken.
    const current = this.entities.find((e: EntityModel) : boolean => e.id === entity.id);
    this.editCopyOf(current ?? entity);
    if (!current) {
      this.closeEditorOfDeletedTable(entity);
      return;
    }
    this.openEntityEditorModal();
  }

  private editCopyOf(entity: EntityModel): void {
    const copy = (): EntityModel => snapshotDiagram([entity], []).entities[0];
    this.openedEntity = copy();
    this.selectedEntity = copy();
  }

  // Brings the open editor up to date with the diagram, which may have changed
  // since the editor took its copy of the table.
  private updateOpenEditor(): void {
    if (!this.isEntityEditorModalOpen) {
      return;
    }

    const current = this.entities.find((e: EntityModel) : boolean => e.id === this.selectedEntity.id);
    if (!current) {
      this.closeEditorOfDeletedTable(this.openedEntity);
      return;
    }

    if (isSameStructure(current, this.openedEntity)) {
      return;
    }

    if (JSON.stringify(this.selectedEntity) === JSON.stringify(this.openedEntity)) {
      this.editCopyOf(current);
      return;
    }

    // From here on only newer changes are worth another warning.
    const edited = this.selectedEntity;
    this.editCopyOf(current);
    this.selectedEntity = edited;
    alert(`The table "${current.key}" was changed by another collaborator while you were editing it. `
      + 'Your changes are still in the editor; saving them replaces the other ones.');
  }

  private closeEditorOfDeletedTable(entity: EntityModel): void {
    this.closeEntityEditorModal();
    this.leaveReplacedDiagram();
    alert(`The table "${entity.key}" was deleted by another collaborator, so it can no longer be edited.`);
  }

  // Keeps the lock from expiring while the editor is open.
  private startLockRenewal(): void {
    this.lockRenewal.unsubscribe();
    this.lockRenewal = interval(LOCK_RENEW_MS).pipe(
      exhaustMap(() => this.collaborationService.lockEntity(this.selectedEntity.id, this.projectId).pipe(
        catchError((error: any) => {
          this.handleRenewalFailure(error);
          return EMPTY;
        })
      ))
    ).subscribe();
  }

  private handleRenewalFailure(error: any): void {
    console.error('Error renewing the lock:', error);
    // The server answers 400 when someone else holds the lock. Any other failure says nothing about
    // it, and the next renewal may succeed.
    if (error.status === 400) {
      this.lockRenewal.unsubscribe();
      this.warnLockLost();
    }
  }

  private handleOwnLockLost({ entityId, reason }: OwnLockLost): void {
    // After an import the new revision already closes the editor.
    if (reason !== 'IMPORT' && this.isEntityEditorModalOpen && this.selectedEntity.id === entityId) {
      this.warnLockLost();
    }
  }

  private warnLockLost(): void {
    alert(`You no longer hold the lock of the table "${this.openedEntity.key}", so other collaborators may edit it. `
      + 'Your changes are still in the editor, and the lock will be requested again when you save them.'
      + this.describeLocks([this.openedEntity]));
  }

  private endEditing(): void {
    this.lockRenewal.unsubscribe();
    this.saveClaim.unsubscribe();
    this.isEntityEditorModalOpen = false;
    this.selectedEntity = {};
    this.openedEntity = {};
  }

  closeEntityEditorModal(): void {
    // Unlock entity when closing modal
    if (this.selectedEntity && this.selectedEntity.id) {
      this.collaborationService.unlockEntity(this.selectedEntity.id, this.projectId).subscribe({
        next: () => {
          console.log('Entity unlocked successfully');
        },
        error: (error: any) => {
          console.error('Error unlocking entity:', error);
        }
      });
    }

    this.endEditing();
  }

  // Sends only what changed since the last server state, so edits other
  // collaborators made meanwhile to other tables are not overwritten.
  sendToServer(): void {
    this.immediateSaveRequested = false;
    const patch = diffDiagram(this.baseState, snapshotDiagram(this.entities, this.relationships));
    if (isEmptyPatch(patch)) {
      return;
    }

    if (this.stompClient && this.stompClient.connected) {
      this.stompClient.publish({
        destination: '/app/patch',
        body: JSON.stringify({ projectId: this.projectId, baseRevision: this.baseRevision, ...patch })
      });
    } else {
      console.log('Cannot send message, stompClient is not connected');
    }
  }

  exportDdl(): void {
    if (!this.projectId) {
      console.error('No project selected for export');
      return;
    }

    this.ddlService.exportDdl(this.projectId).subscribe({
      next: (response) => {
        const filename = `${this.projectId}_diagram.sql`;
        this.ddlService.downloadSqlFile(response.ddlContent, filename);
        console.log('DDL exported successfully');
      },
      error: (error) => {
        console.error('Error exporting DDL:', error);
        alert('Error exporting DDL. Please try again.');
      }
    });
  }

  importDdl(): void {
    if (!this.projectId) {
      console.error('No project selected for import');
      return;
    }

    if (!confirm('Importing a script replaces the whole diagram for every collaborator. Continue?')) {
      return;
    }

    // Trigger file input click
    if (this.fileInput) {
      this.fileInput.nativeElement.click();
    }
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];

    if (!file) {
      return;
    }

    if (!file.name.toLowerCase().endsWith('.sql')) {
      alert('Please select a valid SQL file.');
      return;
    }

    this.ddlService.readSqlFile(file).then((ddlContent) => {
      const importRequest = {
        projectId: this.projectId,
        ddlContent: ddlContent
      };

      this.ddlService.importDdl(importRequest).subscribe({
        next: (result) => {
          console.log('DDL imported successfully');
          alert(this.describeImport(result));
          // Reload the diagram data
          this.loadDiagramData(this.projectId);
        },
        error: (error) => {
          console.error('Error importing DDL:', error);
          // The server explains why a script was refused, e.g. when it has no table.
          const reason = error.error?.message;
          alert(reason
            ? `Error importing DDL: ${reason}`
            : 'Error importing DDL. Please check the file format and try again.');
        }
      });
    }).catch((error) => {
      console.error('Error reading file:', error);
      alert('Error reading file. Please try again.');
    });

    // Reset file input
    input.value = '';
  }

  // What was imported and, when the script had parts a diagram cannot
  // represent, which ones, so the user knows what was left out.
  describeImport(result: ImportDdlResponse | null): string {
    if (!result) {
      return 'DDL imported successfully! Reloading diagram...';
    }

    const lines = [`DDL imported: ${result.tables} table(s) and ${result.relationships} relationship(s).`];
    const warnings = result.warnings ?? [];
    if (warnings.length > 0) {
      lines.push('', 'Some parts of the script could not be represented:');
      warnings.slice(0, MAX_LISTED_IMPORT_WARNINGS).forEach(warning => lines.push(`- ${warning}`));
      if (warnings.length > MAX_LISTED_IMPORT_WARNINGS) {
        lines.push(`...and ${warnings.length - MAX_LISTED_IMPORT_WARNINGS} more.`);
      }
    }
    return lines.join('\n');
  }

  private showPermissionDeniedMessage(): void {
    const roleMessage = this.userRole === 'VIEWER'
      ? 'You have view-only access to this diagram. Contact the project owner for edit permissions.'
      : 'You do not have permission to edit this diagram.';

    alert(roleMessage);
  }

  // Helper methods for the template
  getRoleIcon(): string {
    switch (this.userRole) {
      case 'OWNER': return 'bi-crown';
      case 'EDITOR': return 'bi-pencil';
      case 'VIEWER': return 'bi-eye';
      default: return 'bi-person';
    }
  }

  getUserRoleDisplay(): string {
    switch (this.userRole) {
      case 'OWNER': return 'Owner';
      case 'EDITOR': return 'Editor';
      case 'VIEWER': return 'Viewer';
      default: return 'No Access';
    }
  }

  getFirstName(fullName: string): string {
    if (!fullName) return 'User';
    const parts = fullName.split(' ');
    return parts[0] || 'User';
  }

  getEntityName(entityId: string): string {
    const entity = this.entities.find(e => e.id === entityId);
    return entity?.key || 'Unknown Entity';
  }

  private refreshDiagramBindings(): void {
    if (!this.diagram) return;

    this.diagramRenderer.refreshBindings(this.diagram);
  }

  private handleLockFailure(entity: any): void {
    const message = `❌ Failed to lock entity for editing.\n\nThis might happen if:\n• Another user just started editing it\n• There are stale locks in the system\n• Network connection issues\n\nWould you like to try cleaning up stale locks and retry?`;

    if (confirm(message)) {
      // Try clearing orphaned locks and try again
      this.collaborationService.forceCleanupStaleLocks().subscribe({
        next: () => {
          console.log('Stale locks cleaned up');
          // Reload project locks
          this.loadProjectLocks(this.projectId);

          // Try again after a short delay
          setTimeout(() => {
            this.retryEntityLock(entity);
          }, 500);
        },
        error: (error: any) => {
          console.error('Error cleaning up stale locks:', error);
          alert('❌ Failed to clean up stale locks. Please try again later or contact support.');
        }
      });
    }
  }

  private retryEntityLock(entity: any): void {
    this.collaborationService.lockEntity(entity.id, this.projectId).subscribe({
      next: (lock: EntityLock) => {
        console.log('Entity locked successfully on retry:', lock);
        this.openEditorOf(entity);
      },
      error: (error: any) => {
        console.error('Error locking entity on retry:', error);
        alert('❌ Still unable to lock entity for editing. Please try again later.');
      }
    });
  }

}

