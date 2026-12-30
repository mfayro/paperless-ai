import type { IntakeFields } from './intakeRules.js';

export interface ReviewRow {
  id: string;
  folder: 'review' | 'deferred' | 'duplicates';
  filename: string;
  status: string;
  revision: string;
}
export interface ReviewDetail extends ReviewRow {
  text: string;
  pages: number;
  fields: IntakeFields;
  rule?: string;
  canSubmit: boolean;
  existing?: { id: number; title: string; text: string };
  mail?: { account: string; uid: number; evidence: string[] };
}
export interface MailPreview {
  sender?: string;
  subject: string;
  body?: string;
  attachments: { type: string; bytes: number; text?: string; preview?: string }[];
}
