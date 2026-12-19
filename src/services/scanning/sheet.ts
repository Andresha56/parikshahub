import { createHash } from 'node:crypto';

// A simulated answer-sheet image: a header line and JSON. A real system would run OMR on a scan;
// here "reading" is parsing, and a corrupt image is one that does not parse.
export type SheetData = { sheetId: string; appNo: number; shift: number; answers: string }; // answers: 150 chars of A-D, '-' blank, '?' unreadable mark
export const QUESTIONS = 150;

export const encodeSheet = (s: SheetData) => Buffer.from(`PKSHEET1\n${JSON.stringify(s)}`);

export function readSheet(img: Buffer): SheetData {
  const text = img.toString('utf8');
  if (!text.startsWith('PKSHEET1\n')) throw new Error('not a sheet image');
  const s = JSON.parse(text.slice(9)) as SheetData;
  if (!s.sheetId || !Number.isInteger(s.appNo) || ![1, 2, 3].includes(s.shift) || !/^[A-D?-]{150}$/.test(s.answers)) {
    throw new Error('sheet fields unreadable');
  }
  return s;
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
