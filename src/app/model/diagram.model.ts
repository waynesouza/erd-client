import { EntityModel } from './entity.model';
import { LinkDataModel } from './link-data.model';

export interface DiagramModel {

  nodeDataArray: EntityModel[];
  linkDataArray: LinkDataModel[];
  // Incremented by the server each time the whole diagram is replaced (an import).
  // Absent when the server predates revisions.
  revision?: number;

}
