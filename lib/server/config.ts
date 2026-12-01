import fs from 'fs';
import os from 'os';
import path from 'path';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import defaultConfig from './default-config.json';
import { EmailSignature } from '../shared/render-email';

export type { EmailSignature };

// One version of the email (subject + body). Several can be saved; the one whose id
// matches `activeTemplateId` is what gets sent. The signature is shared by all versions.
export interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
}

export interface EmailConfig {
  activeTemplateId: string;
  templates: EmailTemplate[];
  signature: EmailSignature;
}

const FIELDS = ['subject', 'body'] as const;
const MAX_LENGTH: Record<(typeof FIELDS)[number], number> = { subject: 300, body: 20000 };
const MAX_TEMPLATES = 20;
const MAX_NAME_LENGTH = 100;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// Signature fields are all optional free text: a blank field just doesn't render its
// line in the email. `enabled` toggles the whole block on or off.
const SIGNATURE_TEXT_FIELDS = ['closing', 'name', 'jobTitle', 'company', 'address', 'phone', 'email'] as const;
const SIGNATURE_MAX_LENGTH: Record<(typeof SIGNATURE_TEXT_FIELDS)[number], number> = {
  closing: 100,
  name: 150,
  jobTitle: 150,
  company: 150,
  address: 500,
  phone: 60,
  email: 254,
};

const EMPTY_SIGNATURE: EmailSignature = {
  enabled: false,
  closing: '',
  name: '',
  jobTitle: '',
  company: '',
  address: '',
  phone: '',
  email: '',
};

// Saved edits (from the admin page) are kept in a small JSON database file (lowdb).
// Most serverless hosts (Vercel, Netlify, AWS Lambda, ...) deploy the app to a
// read-only filesystem where only the OS temp dir is writable, and that temp dir is
// wiped on every cold start and isn't shared across instances — so a save there only
// lasts until the next cold start and won't reliably reach every running instance.
// Locally (`next dev` / `next start`) the real project directory is writable, so the
// file lives under `data/` there and persists normally across restarts.
//
// Rather than hardcode a list of platform env vars, this just tries the project
// directory first and falls back to the OS temp dir if that isn't writable.
export function resolveDataPath(filename: string): string {
  const primary = path.join(process.cwd(), 'data', filename);
  try {
    fs.mkdirSync(path.dirname(primary), { recursive: true });
    fs.accessSync(path.dirname(primary), fs.constants.W_OK);
    return primary;
  } catch {
    return path.join(os.tmpdir(), 'resume-email-service', filename);
  }
}

const DEFAULT_CONFIG: EmailConfig = {
  activeTemplateId: defaultConfig.activeTemplateId,
  templates: defaultConfig.templates.map((t) => ({ ...t })),
  signature: { ...EMPTY_SIGNATURE, ...((defaultConfig as { signature?: Partial<EmailSignature> }).signature ?? {}) },
};

const cloneConfig = (c: EmailConfig): EmailConfig => ({
  activeTemplateId: c.activeTemplateId,
  templates: c.templates.map((t) => ({ ...t })),
  signature: { ...c.signature },
});

// Older saves held a single { subject, body, signature }. Turn that into the
// versioned shape: the saved email becomes the first version, the remaining default
// versions are added after it, and the default active version is selected.
function migrateLegacy(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const record = data as Record<string, unknown>;
  if (Array.isArray(record.templates) || typeof record.subject !== 'string') return data;
  const [first, ...rest] = DEFAULT_CONFIG.templates;
  return {
    activeTemplateId: DEFAULT_CONFIG.activeTemplateId,
    templates: [{ ...first, subject: record.subject, body: record.body }, ...rest.map((t) => ({ ...t }))],
    signature: record.signature,
  };
}

let dbPromise: Promise<Low<EmailConfig>> | null = null;

async function getDb(): Promise<Low<EmailConfig>> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const dbPath = resolveDataPath('email-config.json');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new Low<EmailConfig>(new JSONFile(dbPath), cloneConfig(DEFAULT_CONFIG));
      await db.read();
      const migrated = migrateLegacy(db.data);
      const wasLegacy = migrated !== db.data;
      const { value } = validate(migrated);
      db.data = value ?? cloneConfig(DEFAULT_CONFIG);
      if (value && wasLegacy) {
        // Persist the migrated shape so the file matches what the admin page shows.
        await db.write().catch(() => {});
      }
      return db;
    })();
  }
  return dbPromise;
}

function validateSignature(input: unknown): { value?: EmailSignature; error?: string } {
  const record = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const clean = { ...EMPTY_SIGNATURE };

  clean.enabled = Boolean(record.enabled);

  for (const field of SIGNATURE_TEXT_FIELDS) {
    const value = record[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return { error: `Signature "${field}" must be a string.` };
    }
    if (value.length > SIGNATURE_MAX_LENGTH[field]) {
      return { error: `Signature "${field}" must be at most ${SIGNATURE_MAX_LENGTH[field]} characters.` };
    }
    clean[field] = field === 'address' ? value : value.trim();
  }

  return { value: clean };
}

function validateTemplate(input: unknown, index: number): { value?: EmailTemplate; error?: string } {
  const label = `Version ${index + 1}`;
  if (!input || typeof input !== 'object') return { error: `${label} must be an object.` };
  const record = input as Record<string, unknown>;

  const id = record.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return { error: `${label} has an invalid id.` };
  }
  const rawName = typeof record.name === 'string' ? record.name.trim() : '';
  if (rawName.length > MAX_NAME_LENGTH) {
    return { error: `${label} name must be at most ${MAX_NAME_LENGTH} characters.` };
  }
  const clean: EmailTemplate = { id, name: rawName || label, subject: '', body: '' };

  for (const field of FIELDS) {
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return { error: `${label}: "${field}" is required and must be a non-empty string.` };
    }
    if (value.length > MAX_LENGTH[field]) {
      return { error: `${label}: "${field}" must be at most ${MAX_LENGTH[field]} characters.` };
    }
    clean[field] = field === 'body' ? value : value.trim();
  }
  return { value: clean };
}

export function validate(input: unknown): { value?: EmailConfig; error?: string } {
  if (!input || typeof input !== 'object') {
    return { error: 'Configuration must be a JSON object.' };
  }
  const record = input as Record<string, unknown>;

  if (!Array.isArray(record.templates) || record.templates.length === 0) {
    return { error: 'At least one email version is required.' };
  }
  if (record.templates.length > MAX_TEMPLATES) {
    return { error: `At most ${MAX_TEMPLATES} email versions are allowed.` };
  }
  const templates: EmailTemplate[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of record.templates.entries()) {
    const { value, error } = validateTemplate(raw, i);
    if (error) return { error };
    if (seen.has(value!.id)) return { error: `Duplicate version id "${value!.id}".` };
    seen.add(value!.id);
    templates.push(value!);
  }

  const activeTemplateId = record.activeTemplateId;
  if (typeof activeTemplateId !== 'string' || !seen.has(activeTemplateId)) {
    return { error: 'Please choose which email version is active.' };
  }

  const { value: signature, error: signatureError } = validateSignature(record.signature);
  if (signatureError) return { error: signatureError };

  return { value: { activeTemplateId, templates, signature: signature! } };
}

export async function getConfig(): Promise<EmailConfig> {
  const db = await getDb();
  return cloneConfig(db.data);
}

// The version that will actually be sent.
export function activeTemplate(config: EmailConfig): EmailTemplate {
  return config.templates.find((t) => t.id === config.activeTemplateId) ?? config.templates[0];
}

export class ConfigError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function saveConfig(input: unknown): Promise<EmailConfig> {
  const { value, error } = validate(input);
  if (error) throw new ConfigError(error, 400);

  const db = await getDb();
  db.data = value!;
  await db.write();
  return cloneConfig(db.data);
}

export const RESUME_FILE = 'Manish_Chaudhary_Full_Stack_Developer_Resume.pdf';
export const RESUME_PATH = path.join(process.cwd(), 'resume', RESUME_FILE);

export function resumeExists(): boolean {
  try {
    return fs.statSync(RESUME_PATH).isFile();
  } catch {
    return false;
  }
}
