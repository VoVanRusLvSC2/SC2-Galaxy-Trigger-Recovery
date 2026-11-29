/** A UI capability describes a real backend, never a promised future converter. */
export const triggerPreviewLimit = 64 * 1024 ** 2;

export interface MarkupPage {
  text: string;
  offset: number;
  totalBytes: number;
  nextOffset: number | null;
  remoteTree: boolean;
}

export interface MarkupSummary {
  totalLines: number;
  totalPages: number;
}

export interface MarkupTreeRow {
  label: string;
  key?: string;
}

export interface RecoveryField {
  key: string;
  label: string;
  required?: boolean;
  picker?: 'map' | 'folder' | 'json' | 'output';
  initial?: string;
  help?: string;
}
export interface RecoveryAdapter {
  id: string;
  title: string;
  description: string;
  fields: RecoveryField[];
}
export interface RecoveryRequest {
  adapter: string;
  fields: Record<string, string>;
  fullGui: boolean;
  allFunctionsGui?: boolean;
  recoverAttributes?: boolean;
  firstAttributeDefaults?: boolean;
  repairGalaxyCopy?: boolean;
  libraryRoots?: string[];
}
export interface Artifact {
  id: string;
  title: string;
  kind: 'script' | 'markup' | 'report' | 'archive';
  draft?: boolean;
}
export interface DocumentPreview {
  name: string;
  source: string;
  markup: string;
  hasAttributes: boolean;
  suggestedOutput: string;
  sourceFiles: { path: string; text: string }[];
  /** A recovery attempt is available; this is not a conversion or benchmark verdict. */
  canRecover: boolean;
  canRepairGalaxyCopy?: boolean;
  recoveryNotice?: string;
}

export interface PagedDocumentPreview
  extends Omit<DocumentPreview, 'source' | 'sourceFiles' | 'markup'> {
  sourceFiles: string[];
  hasMarkup: boolean;
}
export interface AttributePreview {
  present: boolean;
  definitions: {
    id: string;
    name: string;
    type?: string;
    values: { id: string; name: string }[];
    defaults: { slot: string; value: string }[];
  }[];
  variants: number;
  inferred?: boolean;
  xml?: string;
  error?: string;
}
export interface JobSnapshot {
  phase: 'idle' | 'running' | 'finished' | 'failed' | 'cancelled';
  log: string;
  exitCode?: number;
  output?: string;
  artifacts: Artifact[];
  recoveredArchive?: Artifact;
  recoveredMarkup?: Artifact;
  result?: unknown;
  request?: RecoveryRequest;
  progress?: { percent: number; stage: string };
  error?: string;
}

export interface JobResultOverview {
  status?: string;
  error?: string;
  warning?: string;
  benchmark?: { passed?: boolean };
  variants?: { status?: string; candidate?: string; benchmark?: { passed?: boolean } }[];
  embeddedGui?: { recoveredFunctions: number; functions?: number; embeddedInMod?: boolean };
  dependencyWarnings?: {
    substitutions?: { reference: string; file: string }[];
    packages?: string[];
    includes?: { from: string; include: string; symbols: string[] }[];
  };
}

export type PickerKind = 'map' | 'folder' | 'json' | 'output' | 'library';
export interface FileListing {
  directory: string;
  parent: string;
  home: string;
  selected: string;
  truncated: boolean;
  entries: { name: string; path: string; directory: boolean; package?: boolean }[];
}

export interface FilePlace {
  name: string;
  path: string;
}
