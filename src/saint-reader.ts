import { createHash, randomUUID } from 'node:crypto';
import { SchoolHttpClient, parseUsaintIdentity, type SaintTimetable } from '@alms/ssu-api';
import { z } from 'zod';
import { decryptSchoolSession, encryptSchoolSession } from './crypto.js';
import { AppError } from './errors.js';
import { normalizeSchoolReadError } from './school-read.js';
import { withSchoolSessionLock, type SchoolSessionLockRunner } from './school-session-lock.js';
import { schoolCacheTtl, type SchoolReadCache } from './school-read-cache.js';
import { saintIdentityPage, verifySaintIdentityWithReread } from './saint-identity.js';
import { readSaintTimetable } from './saint-timetable.js';

const stateSchema = z.object({ version: z.literal(1), generation: z.uuid().optional(), identity: z.object({ studentId: z.string().regex(/^\d{6,12}$/) }).passthrough(), jar: z.unknown() }).passthrough();
type Store = {
  runWithSchoolSessionLock?: SchoolSessionLockRunner;
  getEncryptedSchoolSession(owner: string, provider: string): Promise<string | null>;
  replaceEncryptedSchoolSession(owner: string, provider: string, previous: string, next: string): Promise<boolean>;
};
export type Schedule = { id: string; courseId: string | null; courseTitle: string; dayOfWeek: number; startTime: string; endTime: string; room: string | null; professor: string | null };
export interface SaintReader { timetable(owner: string): Promise<{ term: string; entries: Schedule[]; observedAt?: string }> }
type Connector = (state: z.infer<typeof stateSchema>, signal?: AbortSignal) => Promise<{ timetable: SaintTimetable; jar: unknown }>;
const open: Connector = async (state, signal) => {
  const scopedFetch: typeof fetch | undefined = signal ? async (input, init) => {
    signal.throwIfAborted();
    const response = await fetch(input, { ...init, signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) });
    if (signal.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted(); }
    return response;
  } : undefined;
  const http = SchoolHttpClient.fromSessionJar(state.jar, scopedFetch);
  const studentId = state.identity.studentId;
  await verifySaintIdentityWithReread(http, studentId, async () => parseUsaintIdentity((await http.get(saintIdentityPage)).body, studentId));
  const timetable = await readSaintTimetable(http);
  return { timetable, jar: await http.jar.serialize() };
};
const semesters = { '090': '1학기', '091': '여름학기', '092': '2학기', '093': '겨울학기' };
export function createSaintReader(store: Store, key: Buffer, connect: Connector = open, durable?: SchoolReadCache): SaintReader {
  type Result = Awaited<ReturnType<SaintReader['timetable']>>;
  const cache = new Map<string, { generation: string; expiresAt: number; value: Result }>();
  const pending = new Map<string, Promise<Result>>();
  return { timetable(owner) {
    const active = pending.get(owner);
    if (active) return active;
    let attemptedGeneration: string | undefined, attemptedSchoolState: string | undefined;
    const result = withSchoolSessionLock(owner, async signal => {
      signal.throwIfAborted();
      const encrypted = await store.getEncryptedSchoolSession(owner, 'ssu');
      if (!encrypted) { cache.delete(owner); throw new AppError(401, 'SCHOOL_AUTH_REQUIRED', '학교 로그인이 필요합니다.'); }
      let state: z.infer<typeof stateSchema>;
      try { state = stateSchema.parse(decryptSchoolSession(encrypted, key, owner, 'ssu')); }
      catch { throw new AppError(401, 'SCHOOL_AUTH_REQUIRED', '저장된 학교 세션을 확인할 수 없습니다. 다시 로그인해 주세요.'); }
      const existing = cache.get(owner);
      const generation = state.generation ?? randomUUID();
      attemptedGeneration = generation; attemptedSchoolState = encrypted;
      const scope = (encryptedSession: string) => ({ owner, provider: 'ssu', generation, resource: 'saint:timetable', encryptedSession });
      const currentSession = async (expected: string) => {
        signal.throwIfAborted();
        if (await store.getEncryptedSchoolSession(owner, 'ssu') !== expected)
          throw new AppError(409, 'SCHOOL_SESSION_CHANGED', '학교 세션이 갱신됐습니다. 다시 조회해 주세요.');
      };
      if (state.generation && existing?.generation === state.generation && existing.expiresAt > Date.now()) { await currentSession(encrypted); return existing.value; }
      if (state.generation && durable) {
        const persisted = await durable.get<Result>(scope(encrypted)).catch(() => null);
        if (persisted && persisted.expiresAt > Date.now()) {
          await currentSession(encrypted);
          if (!cache.has(owner) && cache.size >= 100) cache.delete(cache.keys().next().value!);
          cache.set(owner, { generation, expiresAt: Math.min(Date.now() + 60_000, persisted.expiresAt), value: persisted.value });
          return persisted.value;
        }
      }
      const response = await connect(state, signal);
      signal.throwIfAborted();
      const updated = encryptSchoolSession({ ...state, generation, jar: response.jar }, key, owner, 'ssu');
      if (!await store.replaceEncryptedSchoolSession(owner, 'ssu', encrypted, updated)) {
        throw new AppError(409, 'SCHOOL_SESSION_CHANGED', '학교 세션이 갱신됐습니다. 다시 조회해 주세요.');
      }
      attemptedSchoolState = updated;
      const term = `${response.timetable.selectedYear}년 ${semesters[response.timetable.selectedSemester]}`;
      const entries = response.timetable.entries.map((entry, index) => ({ ...entry, courseId: null,
        id: createHash('sha256').update(JSON.stringify([term, entry, index])).digest('hex').slice(0, 24) }));
      const value = { term, entries, observedAt: new Date().toISOString() };
      if (durable) await durable.put(scope(updated), value, schoolCacheTtl('saint:timetable')).catch(() => false);
      await currentSession(updated);
      for (const [ownerKey, entry] of cache) if (entry.expiresAt <= Date.now()) cache.delete(ownerKey);
      if (cache.size >= 100) cache.delete(cache.keys().next().value!);
      cache.set(owner, { generation, expiresAt: Date.now() + 60_000, value });
      return value;
    }, { coordinate: store.runWithSchoolSessionLock }).catch(async error => {
      // Coordination failures say nothing about cached school data. A delayed source
      // failure may only remove its own generation while its exact school seal is current.
      const coordinationFailure = error instanceof AppError
        && ['SCHOOL_SESSION_BUSY', 'SCHOOL_SESSION_LOCK_LOST', 'SCHOOL_SESSION_LOCK_REENTRANT'].includes(error.code);
      if (!coordinationFailure && attemptedGeneration && attemptedSchoolState) {
        let current = false;
        try { current = await store.getEncryptedSchoolSession(owner, 'ssu') === attemptedSchoolState; } catch { /* Preserve data when authority cannot be checked. */ }
        if (current && cache.get(owner)?.generation === attemptedGeneration) cache.delete(owner);
        if (durable) await durable.delete(owner, 'ssu', 'saint:timetable', attemptedGeneration, attemptedSchoolState).catch(() => {});
      }
      return normalizeSchoolReadError(error);
    }).finally(() => { pending.delete(owner); });
    pending.set(owner, result);
    return result;
  } };
}
