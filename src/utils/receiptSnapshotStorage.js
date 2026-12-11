import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// The UUID makes each issued PDF and its private companion a distinct revision.
const revisionPattern = /^(RCP-\d+-[A-Z0-9-]{6})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pdf$/;
const privateDirectory = () => path.join(process.cwd(), 'uploads', '.receipt-snapshots');

export function createReceiptRevisionFilename(receiptNumber) {
  return `${receiptNumber}-${randomUUID()}.pdf`;
}

export function receiptDownloadFilename(filename) {
  const receiptNumber = revisionPattern.exec(filename)?.[1];
  return receiptNumber ? `${receiptNumber}.pdf` : filename;
}

function snapshotPath(receiptUrl) {
  const file = receiptUrl?.slice('/uploads/receipts/'.length);
  if (!receiptUrl?.startsWith('/uploads/receipts/') || !revisionPattern.test(file)) return null;
  return path.join(privateDirectory(), `${file}.json`);
}

export async function writeReceiptSnapshot(receiptUrl, snapshot) {
  const target = snapshotPath(receiptUrl);
  if (!target) throw new Error('Invalid receipt revision');
  await fs.mkdir(privateDirectory(), { recursive: true, mode: 0o700 });
  const pending = `${target}.${randomUUID()}.pending`;
  try {
    await fs.writeFile(pending, JSON.stringify({ receiptRevision: receiptUrl, data: snapshot }), { flag: 'wx', mode: 0o600 });
    // Publish only a complete file. Never replace a previously issued snapshot.
    await fs.link(pending, target);
  } finally {
    await fs.rm(pending, { force: true });
  }
}

export async function readReceiptSnapshot(receiptUrl) {
  const target = snapshotPath(receiptUrl);
  if (!target) return null;
  try {
    const stored = JSON.parse(await fs.readFile(target, 'utf8'));
    if (stored?.receiptRevision !== receiptUrl || !stored.data) {
      throw new Error('Receipt snapshot belongs to a different revision');
    }
    return stored.data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('Invalid receipt snapshot JSON');
    throw error;
  }
}

export async function deleteReceiptSnapshot(receiptUrl) {
  const target = snapshotPath(receiptUrl);
  if (target) await fs.rm(target, { force: true });
}
