/**
 * Gone: `nest-error-filter.ts` answers every known error (ACCESS-2a). The file is here for one reason. The modules barrel
 * that codegen generated up to 0.37.1 imports it first, so an app that took the new package and didn't generate again
 * reads here what to do, instead of "Cannot find module". It is not vendored: a vendored app has its own copy of the old one.
 */
import { refuseOlderGeneratedCode } from './base-classes/read-surface';

export const DbConstraintErrorsModule: never = refuseOlderGeneratedCode('nest-db-constraint-filter');
