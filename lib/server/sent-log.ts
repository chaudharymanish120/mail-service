import fs from 'fs';
import path from 'path';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import { resolveDataPath } from './config';

// Every address the resume was successfully sent to, keyed by lowercased email.
// Stored next to the config in data/sent-emails.json (same persistence caveats on
// serverless hosts as the config file — see resolveDataPath).
export interface SentRecord {
  email: string;
  sentAt: string; // ISO timestamp of the most recent send
  count: number;
}

interface SentLog {
  sent: Record<string, SentRecord>;
}

let dbPromise: Promise<Low<SentLog>> | null = null;

function getDb(): Promise<Low<SentLog>> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const dbPath = resolveDataPath('sent-emails.json');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new Low<SentLog>(new JSONFile(dbPath), { sent: {} });
      await db.read();
      if (!db.data || typeof db.data.sent !== 'object' || db.data.sent === null) db.data = { sent: {} };
      return db;
    })();
  }
  return dbPromise;
}

const key = (email: string) => email.trim().toLowerCase();

export async function findSent(email: string): Promise<SentRecord | null> {
  const db = await getDb();
  return db.data.sent[key(email)] ?? null;
}

export async function recordSent(email: string): Promise<SentRecord> {
  const db = await getDb();
  const k = key(email);
  const prev = db.data.sent[k];
  const record: SentRecord = { email: email.trim(), sentAt: new Date().toISOString(), count: (prev?.count ?? 0) + 1 };
  db.data.sent[k] = record;
  await db.write();
  return record;
}
