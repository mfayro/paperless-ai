export interface IntakeFields {
  tags?: number[];
  correspondent?: number;
  document_type?: number;
  storage_path?: number;
}
export interface IntakeRule {
  id: string;
  account: string;
  sender: string;
  scanContains: string[];
  approved: boolean;
  action: { type: 'review' } | { type: 'assign'; fields: IntakeFields };
}
export interface IntakeIdea {
  id: number;
  document: number;
  fields: IntakeFields;
}
export interface IntakeBoard {
  enabled: boolean;
  revision: string;
  accounts: string[];
  rules: IntakeRule[];
  ideas: IntakeIdea[];
  autoImport: boolean;
}
