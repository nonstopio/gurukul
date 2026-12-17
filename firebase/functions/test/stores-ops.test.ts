import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Notice } from '../src/remind.js';
import {
  bucketStoragePort,
  firebaseRoleAdmin,
  firestoreBackupPort,
  firestoreMediaStore,
  firestoreAssignStore,
  firestoreAttemptStatsStore,
  firestoreCooldownAdmin,
  firestoreCourseStore,
  firestoreReminderStore,
  firestoreRollupStore,
} from '../src/stores.js';

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'NOW',
    increment: (n: number) => `+${n}`,
    arrayUnion: (...v: string[]) => `union:${v.join(',')}`,
    arrayRemove: (v: string) => `remove:${v}`,
    delete: () => 'DELETE',
  },
  Timestamp: { fromMillis: (ms: number) => `ts:${ms}` },
  FieldPath: class {
    static documentId = () => '__name__';
    parts: string[];
    constructor(...parts: string[]) {
      this.parts = parts;
    }
  },
}));

const ts = (ms: number) => ({ toMillis: () => ms });
const batchOf = () => ({
  set: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  commit: vi.fn().mockResolvedValue(undefined),
});

describe('firebaseRoleAdmin course grants', () => {
  it('reads the granted ids, with an empty list for a profile without any', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ get: () => ['git'] })
      .mockResolvedValueOnce({ get: () => undefined });
    const db = { doc: vi.fn().mockReturnValue({ get }) } as never;
    const admin = firebaseRoleAdmin({} as never, db);
    expect(await admin.getGrantedCourseIds('u')).toEqual(['git']);
    expect(await admin.getGrantedCourseIds('u')).toEqual([]);
  });

  const grantDb = (snaps: unknown[]) => {
    const batch = batchOf();
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn().mockResolvedValue(snaps),
      batch: vi.fn().mockReturnValue(batch),
    } as never;
    return { batch, db, getAll: (db as { getAll: Mock }).getAll };
  };
  const name = { parts: ['educatorNames', 'u'] };

  it('stores the list and updates educatorIds and names only on courses that exist', async () => {
    const { batch, db, getAll } = grantDb([
      { get: (k: string) => (k === 'displayName' ? 'Asha Rao' : undefined) },
      { exists: true, ref: 'courses/new' },
      { exists: false, ref: 'courses/ghost' },
      { exists: true, ref: 'courses/kept' },
      { exists: true, ref: 'courses/old' },
    ]);
    await firebaseRoleAdmin({} as never, db).applyCourseGrants('u', ['new', 'ghost', 'kept'], {
      added: ['new', 'ghost'],
      removed: ['old'],
    });
    expect(getAll).toHaveBeenCalledWith(
      'users/u',
      'courses/new',
      'courses/ghost',
      'courses/kept',
      'courses/old',
    );
    expect(batch.set).toHaveBeenCalledWith(
      'users/u',
      { grantedCourseIds: ['new', 'ghost', 'kept'] },
      { merge: true },
    );
    expect(batch.update).toHaveBeenCalledTimes(3);
    for (const course of ['courses/new', 'courses/kept']) {
      expect(batch.update).toHaveBeenCalledWith(course, 'educatorIds', 'union:u', name, 'Asha Rao');
    }
    expect(batch.update).toHaveBeenCalledWith(
      'courses/old',
      'educatorIds',
      'remove:u',
      name,
      'DELETE',
    );
    expect(batch.commit).toHaveBeenCalledOnce();
  });

  it('grants without a name when the person has no profile name', async () => {
    const { batch, db } = grantDb([{ get: () => undefined }, { exists: true, ref: 'courses/new' }]);
    await firebaseRoleAdmin({} as never, db).applyCourseGrants('u', ['new'], {
      added: ['new'],
      removed: [],
    });
    expect(batch.update).toHaveBeenCalledWith('courses/new', { educatorIds: 'union:u' });
  });

  it('only stores the list when no course is granted or removed', async () => {
    const batch = batchOf();
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn(),
      batch: vi.fn().mockReturnValue(batch),
    } as never;
    await firebaseRoleAdmin({} as never, db).applyCourseGrants('u', [], { added: [], removed: [] });
    expect((db as { getAll: unknown }).getAll).not.toHaveBeenCalled();
    expect(batch.set).toHaveBeenCalledWith('users/u', { grantedCourseIds: [] }, { merge: true });
    expect(batch.update).not.toHaveBeenCalled();
  });
});

describe('firestoreAssignStore', () => {
  it('adds members to a team, keeping its name and creator, or creates it', async () => {
    const set = vi.fn();
    const update = vi.fn();
    const snaps = [
      { exists: true, get: (k: string) => ({ memberEmails: ['a@x.io'] })[k] },
      { exists: false, get: () => undefined },
    ];
    const db = {
      doc: vi.fn((p: string) => p),
      runTransaction: vi.fn(async (fn: (tx: unknown) => Promise<void>) =>
        fn({ get: vi.fn().mockResolvedValue(snaps.shift()), set, update }),
      ),
    } as never;
    vi.spyOn(Date, 'now').mockReturnValue(9);
    const store = firestoreAssignStore(db);
    await store.addTeamMembers('Educator candidates', ['a@x.io', 'b@x.io']);
    await store.addTeamMembers('Educator candidates', ['c@x.io']);
    expect(update).toHaveBeenCalledWith('teams/educator-candidates', {
      memberEmails: ['a@x.io', 'b@x.io'],
    });
    expect(set).toHaveBeenCalledWith('teams/educator-candidates', {
      name: 'Educator candidates',
      memberEmails: ['c@x.io'],
      createdAt: 9,
    });
    vi.restoreAllMocks();
  });

  it('reads each person’s teams and whether they are staff', async () => {
    const data: Record<string, Record<string, unknown>> = {
      a: { roles: ['educator'], teamIds: ['qa'] },
      b: { roles: ['learner'] },
      d: {},
    };
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi
        .fn()
        .mockResolvedValue(
          ['a', 'b', 'd'].map((id) => ({ id, get: (k: string) => data[id]?.[k] })),
        ),
    } as never;
    expect(await firestoreAssignStore(db).audiences(['a', 'b', 'd'])).toEqual(
      new Map([
        ['a', { teamIds: ['qa'], staff: true }],
        ['b', { teamIds: [], staff: false }],
        ['d', { teamIds: [], staff: false }],
      ]),
    );
    const admin = {
      doc: vi.fn((p: string) => p),
      getAll: vi
        .fn()
        .mockResolvedValue([
          { id: 'c', get: (k: string) => (k === 'roles' ? ['admin'] : undefined) },
        ]),
    } as never;
    expect((await firestoreAssignStore(admin).audiences(['c'])).get('c')?.staff).toBe(true);
    expect(await firestoreAssignStore(db).audiences([])).toEqual(new Map());
  });

  it('reads course status and title, undefined for a missing course', async () => {
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi
        .fn()
        .mockResolvedValue([
          { exists: true, get: (k: string) => (k === 'status' ? 'published' : 'Git') },
          { exists: false },
        ]),
    } as never;
    expect(await firestoreAssignStore(db).courses(['git', 'gone'])).toEqual({
      git: {
        status: 'published',
        title: 'Git',
        access: { visibility: 'public', visibleTeamIds: [] },
      },
      gone: undefined,
    });
  });

  it('adds teams to a course without replacing the ones it has', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const db = { doc: vi.fn(() => ({ update })) } as never;
    await firestoreAssignStore(db).openToTeams('git', ['sales', 'ops']);
    expect((db as { doc: Mock }).doc).toHaveBeenCalledWith('courses/git');
    expect(update).toHaveBeenCalledWith({ visibleTeamIds: 'union:sales,ops' });
  });

  it('finds signed-in users by email in chunks of 30', async () => {
    const emails = Array.from({ length: 31 }, (_, i) => `u${i}@nonstopio.com`);
    const get = vi
      .fn()
      .mockResolvedValueOnce({ docs: [{ id: 'uid0', get: () => emails[0] }] })
      .mockResolvedValueOnce({ docs: [{ id: 'uid30', get: () => emails[30] }] });
    const where = vi.fn().mockReturnValue({ get });
    const db = { collection: vi.fn().mockReturnValue({ where }) } as never;
    const found = await firestoreAssignStore(db).signedInUsers(emails);
    expect(where).toHaveBeenCalledTimes(2);
    expect(where.mock.calls[0]?.[2]).toHaveLength(30);
    expect(where.mock.calls[1]?.[2]).toHaveLength(1);
    expect([...found]).toEqual([
      [emails[0], 'uid0'],
      [emails[30], 'uid30'],
    ]);
    expect(await firestoreAssignStore(db).signedInUsers([])).toEqual(new Map());
  });

  it('reads the profile displayName, or null when there is none', async () => {
    const names: unknown[] = ['Kavya Rao', undefined, 42];
    const get = vi.fn(async () => ({ get: () => names.shift() }));
    const db = { doc: vi.fn((p: string) => ({ path: p, get })) } as never;
    const store = firestoreAssignStore(db);
    expect(await store.profileName('k')).toBe('Kavya Rao');
    expect(await store.profileName('k')).toBeNull();
    expect(await store.profileName('k')).toBeNull();
    expect((db as { doc: ReturnType<typeof vi.fn> }).doc).toHaveBeenCalledWith('users/k');
  });

  it('reports which assignment ids exist', async () => {
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn().mockResolvedValue([
        { exists: true, id: 'a' },
        { exists: false, id: 'b' },
      ]),
    } as never;
    expect(await firestoreAssignStore(db).existingAssignmentIds(['a', 'b'])).toEqual(
      new Set(['a']),
    );
    expect(await firestoreAssignStore(db).existingAssignmentIds([])).toEqual(new Set());
  });

  it('creates assignments (never sets) in batches of 400', async () => {
    const batches = [batchOf(), batchOf()];
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn().mockResolvedValue([{ exists: false, id: 'priya_git' }]),
      batch: vi.fn().mockReturnValueOnce(batches[0]).mockReturnValueOnce(batches[1]),
    } as never;
    const docs = Array.from({ length: 401 }, (_, i) => ({
      id: `git__${i}`,
      email: `u${i}@nonstopio.com`,
      uid: i === 0 ? 'priya' : null,
      courseId: 'git',
      dueAt: i === 0 ? 1000 : null,
      mandatory: true,
      reminder: 'weekly' as const,
      teamId: i === 0 ? 'sales' : null,
    }));
    expect(await firestoreAssignStore(db).createAssignments('k', 'Kavya Rao', docs)).toEqual([]);
    expect(batches[0]?.create).toHaveBeenCalledTimes(400);
    expect(batches[1]?.create).toHaveBeenCalledTimes(1);
    expect(batches[0]?.set).not.toHaveBeenCalled();
    expect(batches[0]?.create).toHaveBeenNthCalledWith(1, 'assignments/git__0', {
      email: 'u0@nonstopio.com',
      uid: 'priya',
      courseId: 'git',
      assignedBy: 'k',
      assignedByName: 'Kavya Rao',
      assignedAt: 'NOW',
      dueAt: 'ts:1000',
      mandatory: true,
      reminder: 'weekly',
      status: 'assigned',
      teamId: 'sales',
    });
    expect(batches[0]?.create).toHaveBeenNthCalledWith(
      2,
      'assignments/git__1',
      expect.objectContaining({ uid: null, dueAt: null, teamId: null }),
    );
    expect(batches[0]?.commit).toHaveBeenCalledOnce();
    expect(batches[1]?.commit).toHaveBeenCalledOnce();
  });

  it('starts an assignment as started or completed when the person already has progress', async () => {
    const batch = batchOf();
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn().mockResolvedValue([
        { exists: true, id: 'priya_git', data: () => ({ completedAt: 5 }) },
        { exists: true, id: 'ravi_git', data: () => ({ completedAt: null }) },
      ]),
      batch: vi.fn().mockReturnValue(batch),
    } as never;
    const doc = (uid: string) => ({
      id: `git__${uid}`,
      email: `${uid}@nonstopio.com`,
      uid,
      courseId: 'git',
      dueAt: null,
      mandatory: true,
      reminder: 'weekly' as const,
      teamId: null,
    });
    await firestoreAssignStore(db).createAssignments('k', null, [doc('priya'), doc('ravi')]);
    expect(batch.create).toHaveBeenNthCalledWith(
      1,
      'assignments/git__priya',
      expect.objectContaining({ status: 'completed' }),
    );
    expect(batch.create).toHaveBeenNthCalledWith(
      2,
      'assignments/git__ravi',
      expect.objectContaining({ status: 'started' }),
    );
  });

  it('returns the ids of a batch that failed and still writes the others', async () => {
    const bad = { ...batchOf(), commit: vi.fn().mockRejectedValue(new Error('boom')) };
    const good = batchOf();
    const db = {
      doc: vi.fn((p: string) => p),
      batch: vi.fn().mockReturnValueOnce(bad).mockReturnValueOnce(good),
    } as never;
    const docs = Array.from({ length: 401 }, (_, i) => ({
      id: `git__${i}`,
      email: `u${i}@nonstopio.com`,
      uid: null,
      courseId: 'git',
      dueAt: null,
      mandatory: true,
      reminder: 'weekly' as const,
      teamId: null,
    }));
    const failed = await firestoreAssignStore(db).createAssignments('k', 'Kavya Rao', docs);
    expect(failed).toHaveLength(400);
    expect(failed[0]).toBe('git__0');
    expect(good.commit).toHaveBeenCalledOnce();
  });

  it('bumps the course counters and the org total in one batch, and audits', async () => {
    const batch = batchOf();
    const add = vi.fn().mockResolvedValue(undefined);
    const db = {
      doc: vi.fn((p: string) => p),
      batch: vi.fn().mockReturnValue(batch),
      collection: vi.fn().mockReturnValue({ add }),
    } as never;
    const store = firestoreAssignStore(db);
    await store.bumpAssigned({ git: 2, sql: 3 });
    expect(batch.set).toHaveBeenCalledWith('stats/course_git', { assigned: '+2' }, { merge: true });
    expect(batch.set).toHaveBeenCalledWith('stats/course_sql', { assigned: '+3' }, { merge: true });
    expect(batch.set).toHaveBeenCalledWith(
      'stats/org',
      { assignmentsTotal: '+5' },
      { merge: true },
    );
    expect(batch.commit).toHaveBeenCalledOnce();
    await store.audit({ action: 'assign', by: 'k', detail: { count: 5 } });
    expect(add).toHaveBeenCalledWith({
      action: 'assign',
      by: 'k',
      detail: { count: 5 },
      at: 'NOW',
    });
  });
});

describe('firestoreCooldownAdmin', () => {
  const dbWith = (snap: object) => {
    const update = vi.fn().mockResolvedValue(undefined);
    const add = vi.fn().mockResolvedValue(undefined);
    const doc = vi.fn(() => ({ get: vi.fn().mockResolvedValue(snap), update }));
    return { db: { doc, collection: vi.fn().mockReturnValue({ add }) } as never, update, add, doc };
  };

  it('sets lastAttemptAt of that Quiz to epoch 0', async () => {
    const { db, update, doc } = dbWith({ exists: true, get: () => ({ attempts: 1 }) });
    expect(await firestoreCooldownAdmin(db).resetCooldown('u', 'git', 'pk')).toBe(true);
    expect(doc).toHaveBeenCalledWith('progress/u_git');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ parts: ['quiz', 'pk', 'lastAttemptAt'] }),
      'ts:0',
    );
  });

  it('reports a missing progress document or Quiz entry, changing nothing', async () => {
    for (const snap of [{ exists: false }, { exists: true, get: () => undefined }]) {
      const { db, update } = dbWith(snap);
      expect(await firestoreCooldownAdmin(db).resetCooldown('u', 'git', 'pk')).toBe(false);
      expect(update).not.toHaveBeenCalled();
    }
  });

  it('audits with a server timestamp', async () => {
    const { db, add } = dbWith({});
    await firestoreCooldownAdmin(db).audit({ action: 'cooldown.reset', by: 'k', detail: {} });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ at: 'NOW' }));
  });
});

describe('firestoreReminderStore', () => {
  const data = (over: object = {}) => ({
    email: 'a@nonstopio.com',
    courseId: 'git',
    status: 'started',
    mandatory: true,
    reminder: 'weekly',
    assignedAt: ts(10),
    dueAt: ts(20),
    lastRemindedAt: ts(30),
    ...over,
  });
  const snap = (id: string, over: object = {}) => ({ id, data: () => data(over) });
  const expected = {
    id: 'x',
    email: 'a@nonstopio.com',
    courseId: 'git',
    status: 'started',
    mandatory: true,
    reminder: 'weekly',
    assignedAt: 10,
    dueAt: 20,
    lastRemindedAt: 30,
    teamId: null,
    dueSoonSentAt: null,
    overdueSentAt: null,
  };

  /** A query over `docs` that pages the way readAll asks: orderBy, limit, startAfter. */
  const paged = (docs: object[]) => {
    const pageFrom = (start: number, size: number) => ({
      get: async () => {
        const page = docs.slice(start, start + size);
        return { docs: page, size: page.length };
      },
      startAfter: (last: object) => pageFrom(docs.indexOf(last) + 1, size),
    });
    return { orderBy: vi.fn().mockReturnValue({ limit: (size: number) => pageFrom(0, size) }) };
  };

  it('lists a course’s open assignments, reading times as milliseconds', async () => {
    const query = paged([
      snap('x'),
      snap('y', { dueAt: null, lastRemindedAt: undefined, mandatory: false }),
    ]);
    const where2 = vi.fn().mockReturnValue(query);
    const where1 = vi.fn().mockReturnValue({ where: where2 });
    const db = { collection: vi.fn().mockReturnValue({ where: where1 }) } as never;
    const out = await firestoreReminderStore(db).forCourse('git');
    expect(where1).toHaveBeenCalledWith('courseId', '==', 'git');
    expect(where2).toHaveBeenCalledWith('status', 'in', ['assigned', 'started']);
    expect(out[0]).toEqual(expected);
    expect(out[1]).toMatchObject({ id: 'y', mandatory: false, dueAt: null, lastRemindedAt: null });
  });

  it('reads the team and the deadline notice stamps', async () => {
    const query = paged([
      snap('x', { teamId: 'sales', dueSoonSentAt: ts(40), overdueSentAt: ts(50) }),
    ]);
    const where = vi.fn().mockReturnValue(query);
    const db = { collection: vi.fn().mockReturnValue({ where }) } as never;
    expect(await firestoreReminderStore(db).scheduled()).toEqual([
      { ...expected, teamId: 'sales', dueSoonSentAt: 40, overdueSentAt: 50 },
    ]);
  });

  it.each([1000, 2000, 2001])(
    'reads every open assignment of a course and of the org when there are %i',
    async (n) => {
      const docs = Array.from({ length: n }, (_, i) => snap(`a${i}`));
      const where2 = vi.fn().mockReturnValue(paged(docs));
      const byCourse = { collection: () => ({ where: () => ({ where: where2 }) }) } as never;
      const org = { collection: () => ({ where: () => paged(docs) }) } as never;
      expect(await firestoreReminderStore(byCourse).forCourse('git')).toHaveLength(n);
      expect(await firestoreReminderStore(org).scheduled()).toHaveLength(n);
    },
  );

  it('lists the assignments of emails in chunks of 30', async () => {
    const emails = Array.from({ length: 31 }, (_, i) => `u${i}@nonstopio.com`);
    const get = vi
      .fn()
      .mockResolvedValueOnce({ docs: [snap('x')] })
      .mockResolvedValueOnce({ docs: [snap('y')] });
    const where = vi.fn().mockReturnValue({ get });
    const db = { collection: vi.fn().mockReturnValue({ where }) } as never;
    const out = await firestoreReminderStore(db).forEmails(emails);
    expect(out.map((c) => c.id)).toEqual(['x', 'y']);
    expect(where).toHaveBeenCalledTimes(2);
  });

  it('lists every open assignment for the daily run', async () => {
    const where = vi.fn().mockReturnValue(paged([snap('x')]));
    const db = { collection: vi.fn().mockReturnValue({ where }) } as never;
    expect(await firestoreReminderStore(db).scheduled()).toEqual([expected]);
    expect(where).toHaveBeenCalledOnce();
    expect(where).toHaveBeenCalledWith('status', 'in', ['assigned', 'started']);
  });

  it('reads course titles, none when there are no ids', async () => {
    const db = {
      doc: vi.fn((p: string) => p),
      getAll: vi.fn().mockResolvedValue([{ id: 'git', get: () => 'Git basics' }]),
    } as never;
    expect(await firestoreReminderStore(db).courseTitles(['git'])).toEqual({ git: 'Git basics' });
    expect(await firestoreReminderStore(db).courseTitles([])).toEqual({});
  });

  it('stamps lastRemindedAt in batches of 400', async () => {
    const batches = [batchOf(), batchOf()];
    const db = {
      doc: vi.fn((p: string) => p),
      batch: vi.fn().mockReturnValueOnce(batches[0]).mockReturnValueOnce(batches[1]),
    } as never;
    await firestoreReminderStore(db).markReminded(Array.from({ length: 401 }, (_, i) => `a${i}`));
    expect(batches[0]?.update).toHaveBeenCalledTimes(400);
    expect(batches[1]?.update).toHaveBeenCalledWith('assignments/a400', { lastRemindedAt: 'NOW' });
  });

  it('stamps each notice in its own field, in batches of 400', async () => {
    const batches = [batchOf(), batchOf()];
    const db = {
      doc: vi.fn((p: string) => p),
      batch: vi.fn().mockReturnValueOnce(batches[0]).mockReturnValueOnce(batches[1]),
    } as never;
    const notices: Record<string, Notice> = Object.fromEntries(
      Array.from({ length: 401 }, (_, i) => [`a${i}`, i === 400 ? 'overdue' : 'dueSoon']),
    );
    await firestoreReminderStore(db).markNoticed(notices);
    expect(batches[0]?.update).toHaveBeenCalledTimes(400);
    expect(batches[0]?.update).toHaveBeenCalledWith('assignments/a0', { dueSoonSentAt: 'NOW' });
    expect(batches[1]?.update).toHaveBeenCalledWith('assignments/a400', { overdueSentAt: 'NOW' });
  });

  it('reads the current managers of existing teams, and one team', async () => {
    const team = (id: string, fields: Record<string, unknown>) => ({
      id,
      exists: true,
      get: (k: string) => fields[k],
    });
    const getAll = vi
      .fn()
      .mockResolvedValueOnce([
        team('sales', { name: 'Sales', managerEmails: ['m@nonstopio.com', 3] }),
        team('ops', {}),
        { id: 'gone', exists: false },
      ])
      .mockResolvedValueOnce([team('sales', { name: 'Sales', memberEmails: ['p@nonstopio.com'] })])
      .mockResolvedValueOnce([{ id: 'gone', exists: false }]);
    const db = { doc: vi.fn((p: string) => p), getAll } as never;
    const store = firestoreReminderStore(db);
    expect(await store.teamManagers(['sales', 'ops', 'gone'])).toEqual({
      sales: ['m@nonstopio.com'],
      ops: [],
    });
    expect(getAll).toHaveBeenCalledWith('teams/sales', 'teams/ops', 'teams/gone');
    expect(await store.team('sales')).toEqual({
      id: 'sales',
      name: 'Sales',
      memberEmails: ['p@nonstopio.com'],
      managerEmails: [],
    });
    expect(await store.team('gone')).toBeUndefined();
    expect(await store.teamManagers([])).toEqual({});
    expect(getAll).toHaveBeenCalledTimes(3);
  });

  it('reads the reminder switch, off when config is missing or empty', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ get: () => ({ enabled: true }) })
      .mockResolvedValueOnce({ get: () => ({ enabled: false }) })
      .mockResolvedValueOnce({ get: () => undefined });
    const db = { doc: vi.fn().mockReturnValue({ get }) } as never;
    const store = firestoreReminderStore(db);
    expect(await store.remindersEnabled()).toBe(true);
    expect(await store.remindersEnabled()).toBe(false);
    expect(await store.remindersEnabled()).toBe(false);
  });

  it('audits', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const db = { collection: vi.fn().mockReturnValue({ add }) } as never;
    await firestoreReminderStore(db).audit({ action: 'reminders.send', by: 'k', detail: {} });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ at: 'NOW' }));
  });
});

describe('firestoreAttemptStatsStore', () => {
  it('reads the learner’s progress', async () => {
    const db = {
      doc: vi.fn((p: string) => ({ get: async () => ({ data: () => ({ p }) }) })),
    } as never;
    expect(await firestoreAttemptStatsStore(db).progress('u', 'git')).toEqual({
      p: 'progress/u_git',
    });
  });

  it('adds score and first-try counters to the course and the org in one batch', async () => {
    const batch = batchOf();
    const db = { doc: vi.fn((p: string) => p), batch: vi.fn().mockReturnValue(batch) } as never;
    await firestoreAttemptStatsStore(db).bumpAttemptStats('git', {
      scoreSum: 0.5,
      scoreCount: 1,
      questionFirstTry: { q1: { correct: 1, total: 1 } },
      firstTryTotal: 1,
      firstTryPassed: 0,
    });
    expect(batch.set).toHaveBeenCalledWith(
      'stats/course_git',
      {
        scoreSum: '+0.5',
        scoreCount: '+1',
        questionFirstTry: { q1: { correct: '+1', total: '+1' } },
      },
      { merge: true },
    );
    expect(batch.set).toHaveBeenCalledWith(
      'stats/org',
      {
        quizScoreSum: '+0.5',
        quizScoreCount: '+1',
        quizFirstTryTotal: '+1',
        quizFirstTryPassed: '+0',
      },
      { merge: true },
    );
    expect(batch.commit).toHaveBeenCalledTimes(1);
  });
});

describe('firestoreRollupStore', () => {
  const countQuery = (n: number) => ({
    count: () => ({ get: async () => ({ data: () => ({ count: n }) }) }),
  });
  /** A query over `docs` that pages the way readAll asks: orderBy, limit, startAfter. */
  const pagedQuery = (docs: object[]) => {
    const calls: unknown[] = [];
    const pageFrom = (start: number, size: number) => ({
      get: async () => {
        const page = docs.slice(start, start + size);
        return { docs: page, size: page.length };
      },
      startAfter: (last: object) => {
        calls.push(last);
        return pageFrom(docs.indexOf(last) + 1, size);
      },
    });
    return {
      calls,
      orderBy: vi.fn().mockReturnValue({ limit: (size: number) => pageFrom(0, size) }),
    };
  };
  const snap = (id: string, data: object) => ({
    id,
    data: () => data,
    get: (field: string) => (data as Record<string, unknown>)[field],
  });

  it('counts with aggregation queries and overwrites the org totals and a course’s assigned', async () => {
    const set = vi.fn().mockResolvedValue(undefined);
    const whereProgress = vi.fn().mockReturnValue(countQuery(80));
    const whereAssignments = vi.fn((field: string) => countQuery(field === 'status' ? 90 : 7));
    const doc = vi.fn().mockReturnValue({ set });
    const db = {
      collection: vi.fn((name: string) =>
        name === 'users'
          ? countQuery(120)
          : name === 'progress'
            ? { where: whereProgress }
            : { ...countQuery(300), where: whereAssignments },
      ),
      doc,
    } as never;
    const store = firestoreRollupStore(db);
    expect(await store.countUsers()).toBe(120);
    expect(await store.countActiveSince(5000)).toBe(80);
    expect(whereProgress).toHaveBeenCalledWith('lastActiveAt', '>=', 'ts:5000');
    expect(await store.countAssignments()).toBe(300);
    expect(await store.countCompletedAssignments()).toBe(90);
    expect(whereAssignments).toHaveBeenCalledWith('status', '==', 'completed');
    expect(await store.countCourseAssignments('git')).toBe(7);
    expect(whereAssignments).toHaveBeenCalledWith('courseId', '==', 'git');
    const counts = {
      usersTotal: 1,
      activeLearners30d: 2,
      assignmentsTotal: 3,
      assignmentsCompleted: 4,
    };
    await store.writeOrgCounts(counts);
    expect(doc).toHaveBeenCalledWith('stats/org');
    expect(set).toHaveBeenCalledWith(counts, { merge: true });
    await store.writeAssigned('git', 9);
    expect(doc).toHaveBeenCalledWith('stats/course_git');
    expect(set).toHaveBeenLastCalledWith({ assigned: 9 }, { merge: true });
  });

  it('keeps when the last run started, and what it skipped, on counters/rollup', async () => {
    const set = vi.fn().mockResolvedValue(undefined);
    const stored: Record<string, unknown> = {};
    const doc = vi
      .fn()
      .mockReturnValue({ set, get: async () => ({ get: (f: string) => stored[f] }) });
    const store = firestoreRollupStore({ doc } as never);
    expect(await store.lastRun()).toEqual({ ranAt: null, retry: [] });
    Object.assign(stored, { ranAt: ts(42), retry: ['git'] });
    expect(await store.lastRun()).toEqual({ ranAt: 42, retry: ['git'] });
    await store.finishRun({ ranAt: 99, retry: ['sql'] });
    expect(doc).toHaveBeenCalledWith('counters/rollup');
    expect(set).toHaveBeenCalledWith({ ranAt: 'ts:99', retry: ['sql'] });
  });

  it('reads every course in pages of 500, and progress by activity, course and learner', async () => {
    const progressDocs = Array.from({ length: 1000 }, (_, i) => snap(`p${i}`, { n: i }));
    const progress = pagedQuery(progressDocs);
    const where = vi.fn().mockReturnValue(progress);
    const courses = pagedQuery([
      snap('git', { title: 'Git', publishedAt: ts(7) }),
      snap('draft', { title: 'Draft' }),
    ]);
    const db = { collection: (name: string) => (name === 'progress' ? { where } : courses) };
    const store = firestoreRollupStore(db as never);
    const read = await store.progressActiveSince(5000);
    expect(where).toHaveBeenLastCalledWith('lastActiveAt', '>=', 'ts:5000');
    expect(progress.orderBy).toHaveBeenLastCalledWith('lastActiveAt');
    expect(read).toHaveLength(1000);
    expect(read[999]).toEqual({ n: 999 });
    expect(progress.calls).toEqual([progressDocs[499], progressDocs[999]]);
    expect(await store.courseProgress('git')).toHaveLength(1000);
    expect(where).toHaveBeenLastCalledWith('courseId', '==', 'git');
    expect(progress.orderBy).toHaveBeenLastCalledWith('__name__');
    expect(await store.learnerProgress('u1')).toHaveLength(1000);
    expect(where).toHaveBeenLastCalledWith('uid', '==', 'u1');
    expect(await store.courses()).toEqual([
      { id: 'git', publishedAtMs: 7, data: { title: 'Git', publishedAt: expect.anything() } },
      { id: 'draft', publishedAtMs: 0, data: { title: 'Draft' } },
    ]);
    expect(courses.calls).toEqual([]);
  });

  it('reads the named profiles and roster entries, skipping a missing name or entry', async () => {
    const docs: Record<string, object | undefined> = {
      'users/u1': { displayName: 'Asha Rao' },
      'users/u2': {},
      'courses/git/learners/u1': { displayName: 'Asha' },
      'courses/git/learners/u2': {},
      'courses/sql/learners/u1': undefined,
    };
    const getAll = vi.fn(async (...paths: string[]) =>
      paths.map((p) => ({
        ...snap(p.split('/').at(-1) as string, docs[p] ?? {}),
        exists: docs[p] !== undefined,
      })),
    );
    const store = firestoreRollupStore({ doc: (p: string) => p, getAll } as never);
    expect(await store.userNames(['u1', 'u2'])).toEqual(new Map([['u1', 'Asha Rao']]));
    expect(getAll).toHaveBeenLastCalledWith('users/u1', 'users/u2');
    expect(
      await store.rosters([
        { courseId: 'git', uid: 'u1' },
        { courseId: 'git', uid: 'u2' },
        { courseId: 'sql', uid: 'u1' },
      ]),
    ).toEqual(
      new Map([
        [
          'git',
          new Map([
            ['u1', 'Asha'],
            ['u2', ''],
          ]),
        ],
      ]),
    );
    await store.userNames(Array.from({ length: 301 }, (_, i) => `u${i}`));
    expect(getAll).toHaveBeenCalledTimes(4);
  });

  it('writes a recount, and the org’s share of it, only when the counters are unchanged', async () => {
    const stored = { started: 5, completed: 2 } as Record<string, unknown>;
    const version = { updateTime: { valueOf: () => '10.5' } };
    const tx = {
      get: vi.fn(async () => version),
      set: vi.fn(),
    };
    const db = {
      doc: vi.fn((p: string) => ({
        path: p,
        get: async () => ({ ...version, get: (f: string) => stored[f] }),
      })),
      runTransaction: (run: (t: typeof tx) => unknown) => run(tx),
    };
    const store = firestoreRollupStore(db as never);
    expect(await store.courseStats('git')).toEqual({ started: 5, completed: 2, version: '10.5' });
    const counts = {
      assigned: 1,
      started: 6,
      completed: 2,
      certified: 0,
      chapterCompletions: [],
      finishDaysSum: 0,
      finishDaysHistogram: {},
    };
    const org = { started: 1, completed: 0 };
    expect(await store.writeCourseCounts('git', counts, { version: '9.0', org })).toBe(false);
    expect(tx.set).not.toHaveBeenCalled();
    expect(await store.writeCourseCounts('git', counts, { version: '10.5', org })).toBe(true);
    expect(tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'stats/course_git' }),
      counts,
      {
        mergeFields: Object.keys(counts),
      },
    );
    expect(tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'stats/org' }),
      { started: '+1', completed: '+0' },
      { merge: true },
    );
  });

  it('reads a course with no counters yet as zero, with no version', async () => {
    const db = { doc: () => ({ get: async () => ({ get: () => undefined }) }) };
    expect(await firestoreRollupStore(db as never).courseStats('git')).toEqual({
      started: 0,
      completed: 0,
      version: null,
    });
  });

  it('merges roster entries in batches of 500', async () => {
    const batches = [batchOf(), batchOf()];
    const db = {
      doc: vi.fn((p: string) => p),
      batch: vi.fn(() => batches[db.batch.mock.calls.length - 1]),
    };
    const writes = Array.from({ length: 501 }, (_, i) => ({
      courseId: 'git',
      uid: `u${i}`,
      displayName: 'Asha Rao',
      startedAt: ts(1) as never,
    }));
    await firestoreRollupStore(db as never).writeRoster(writes);
    expect(batches[0]?.set).toHaveBeenCalledTimes(500);
    expect(batches[0]?.set).toHaveBeenCalledWith(
      'courses/git/learners/u0',
      { displayName: 'Asha Rao', startedAt: writes[0]?.startedAt },
      { merge: true },
    );
    expect(batches[1]?.set).toHaveBeenCalledTimes(1);
    expect(batches[1]?.commit).toHaveBeenCalled();
  });
});

describe('firestoreCourseStore', () => {
  /** A db whose documents are plain objects with the few methods the adapter uses. */
  function dbWith(docs: Record<string, object | undefined>) {
    const tx = {
      get: vi.fn(async (ref: { path: string }) => ({
        exists: docs[ref.path] !== undefined,
        data: () => docs[ref.path],
      })),
      set: vi.fn(),
      update: vi.fn(),
    };
    const refOf = (path: string): object => ({
      path,
      get: async () => ({ exists: docs[path] !== undefined, data: () => docs[path] }),
      update: updates,
      collection: (name: string) => ({ doc: (id: string) => refOf(`${path}/${name}/${id}`) }),
    });
    const updates = vi.fn().mockResolvedValue(undefined);
    const add = vi.fn().mockResolvedValue(undefined);
    const db = {
      doc: refOf,
      collection: vi.fn().mockReturnValue({ add }),
      runTransaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    } as never;
    return { db, tx, updates, add };
  }
  const live = { version: 2, status: 'published', educatorIds: ['asha'] };
  const draft = { rev: 4, course: { id: 'c' }, answers: { pk: { q: ['a'] } } };
  const plan = {
    version: 3,
    course: { id: 'c', title: 'T' },
    access: { visibility: 'teams', visibleTeamIds: ['qa'] },
    answers: { pk: { q: ['a'] } },
  } as never;

  it('reads the live course and the draft, with undefined for missing ones', async () => {
    const { db } = dbWith({ 'courses/c': live, 'courses/c/drafts/current': draft });
    const store = firestoreCourseStore(db);
    expect(await store.getLive('c')).toEqual(live);
    expect(await store.getLive('x')).toBeUndefined();
    expect(await store.getDraft('c')).toEqual(draft);
    expect(await store.getDraft('x')).toBeUndefined();
  });

  it('creates the course, its first draft and the grant, unless the id is taken', async () => {
    const input = {
      courseId: 'c',
      uid: 'asha',
      course: { id: 'c' },
      draft: { course: { id: 'c', title: 'T' }, answers: {} },
    } as never;
    const fresh = dbWith({});
    expect(await firestoreCourseStore(fresh.db).create(input)).toBe(true);
    expect(fresh.tx.set).toHaveBeenCalledWith(expect.objectContaining({ path: 'courses/c' }), {
      id: 'c',
    });
    expect(fresh.tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'courses/c/drafts/current' }),
      { rev: 1, updatedAt: 'NOW', updatedBy: 'asha', course: { id: 'c', title: 'T' }, answers: {} },
    );
    expect(fresh.tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'users/asha' }),
      { grantedCourseIds: 'union:c' },
      { merge: true },
    );
    const taken = dbWith({ 'courses/c': live });
    expect(await firestoreCourseStore(taken.db).create(input)).toBe(false);
    expect(taken.tx.set).not.toHaveBeenCalled();
  });

  it('publishes: writes the live course, the answers and the version snapshot', async () => {
    const { db, tx } = dbWith({ 'courses/c': live, 'courses/c/drafts/current': draft });
    const decide = vi.fn().mockReturnValue(plan);
    expect(await firestoreCourseStore(db).release('c', 'asha', null, decide)).toBe(3);
    expect(decide).toHaveBeenCalledWith({ live, draft, snapshot: undefined });
    const published = {
      id: 'c',
      title: 'T',
      visibility: 'teams',
      visibleTeamIds: ['qa'],
      publishedAt: 'NOW',
    };
    expect(tx.set).toHaveBeenCalledWith(expect.objectContaining({ path: 'courses/c' }), published);
    expect(tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'courses/c/private/answers' }),
      { pk: { q: ['a'] } },
    );
    expect(tx.set).toHaveBeenCalledWith(expect.objectContaining({ path: 'courses/c/versions/3' }), {
      version: 3,
      publishedAt: 'NOW',
      publishedBy: 'asha',
      course: published,
      answers: { pk: { q: ['a'] } },
    });
    expect(tx.set).toHaveBeenCalledTimes(3);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("publishes: removes the draft's answersChanged mark when the plan says so", async () => {
    const { db, tx } = dbWith({ 'courses/c': live, 'courses/c/drafts/current': draft });
    const decide = vi.fn().mockReturnValue({ ...(plan as object), clearAnswersChanged: true });
    await firestoreCourseStore(db).release('c', 'asha', null, decide);
    expect(tx.update).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'courses/c/drafts/current' }),
      { answersChanged: 'DELETE' },
    );
  });

  it('rolls back: loads the snapshot and resets the draft', async () => {
    const snapshot = { version: 1, course: { id: 'c' }, answers: {} };
    const { db, tx } = dbWith({ 'courses/c': live, 'courses/c/versions/1': snapshot });
    const reset = { rev: 5, course: { id: 'c' }, answers: {} };
    const decide = vi.fn().mockReturnValue({ ...(plan as object), resetDraft: reset });
    await firestoreCourseStore(db).release('c', 'asha', 1, decide);
    expect(decide).toHaveBeenCalledWith({ live, draft: undefined, snapshot });
    expect(tx.set).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'courses/c/drafts/current' }),
      { ...reset, updatedAt: 'NOW', updatedBy: 'asha' },
    );
  });

  it('passes an undefined live course to decide when there is none', async () => {
    const { db } = dbWith({});
    const decide = vi.fn().mockReturnValue(plan);
    await firestoreCourseStore(db).release('c', 'asha', null, decide);
    expect(decide).toHaveBeenCalledWith({ live: undefined, draft: undefined, snapshot: undefined });
  });

  it('sets the status and audits with a server timestamp', async () => {
    const { db, updates, add } = dbWith({});
    const store = firestoreCourseStore(db);
    await store.setStatus('c', 'archived');
    expect(updates).toHaveBeenCalledWith({ status: 'archived' });
    await store.setAccess('c', { visibility: 'teams', visibleTeamIds: ['qa'] });
    expect(updates).toHaveBeenCalledWith({ visibility: 'teams', visibleTeamIds: ['qa'] });
    await store.audit({ action: 'course.archive', by: 'k', detail: {} });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ at: 'NOW' }));
  });
});

describe('firestoreBackupPort', () => {
  it('exports every collection of the default database to the prefix', async () => {
    const admin = {
      getProjectId: vi.fn().mockResolvedValue('demo-gurukul'),
      databasePath: vi.fn((p: string, d: string) => `projects/${p}/databases/${d}`),
      exportDocuments: vi.fn().mockResolvedValue([{}]),
    };
    await firestoreBackupPort(admin as never).exportTo('gs://b/backups/2026-11-01');
    expect(admin.exportDocuments).toHaveBeenCalledWith({
      name: 'projects/demo-gurukul/databases/(default)',
      outputUriPrefix: 'gs://b/backups/2026-11-01',
      collectionIds: [],
    });
  });
});

describe('bucketStoragePort', () => {
  it('lists a course media folder with creation times, and an unknown time as undefined', async () => {
    const getFiles = vi.fn().mockResolvedValue([
      [
        { name: 'courses/c/media/a.png', metadata: { timeCreated: '2026-01-02T03:04:05.000Z' } },
        { name: 'courses/c/media/b.png', metadata: {} },
        { name: 'courses/c/media/c.png', metadata: { timeCreated: 'not a date' } },
      ],
    ]);
    const port = bucketStoragePort({ getFiles, file: vi.fn() });
    expect(await port.listMedia('c')).toEqual([
      { path: 'courses/c/media/a.png', createdAt: new Date('2026-01-02T03:04:05.000Z') },
      { path: 'courses/c/media/b.png', createdAt: undefined },
      { path: 'courses/c/media/c.png', createdAt: undefined },
    ]);
    expect(getFiles).toHaveBeenCalledWith({ prefix: 'courses/c/media/' });
  });

  it('deletes one object by path', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const file = vi.fn().mockReturnValue({ delete: del });
    await bucketStoragePort({ getFiles: vi.fn(), file }).deleteFile('courses/c/media/a.png');
    expect(file).toHaveBeenCalledWith('courses/c/media/a.png');
    expect(del).toHaveBeenCalledTimes(1);
  });
});

describe('firestoreMediaStore', () => {
  it('lists the ids of the courses that exist', async () => {
    const select = vi
      .fn()
      .mockReturnValue({ get: vi.fn().mockResolvedValue({ docs: [{ id: 'a' }, { id: 'b' }] }) });
    const db = { collection: vi.fn().mockReturnValue({ select }) } as never;
    expect(await firestoreMediaStore(db).listCourseIds()).toEqual(['a', 'b']);
    expect(select).toHaveBeenCalledWith();
  });

  const dbWith = (live: unknown, draft: unknown, versions: unknown[]) => {
    const ref = {
      get: vi.fn().mockResolvedValue(live),
      collection: vi.fn((name: string) =>
        name === 'drafts'
          ? { doc: vi.fn().mockReturnValue({ get: vi.fn().mockResolvedValue(draft) }) }
          : { get: vi.fn().mockResolvedValue({ docs: versions }) },
      ),
    };
    return { db: { doc: vi.fn().mockReturnValue(ref) } as never, ref };
  };

  it('returns the live document, the draft course and each version course', async () => {
    const { db } = dbWith(
      { exists: true, data: () => ({ title: 'live' }) },
      { exists: true, get: (k: string) => (k === 'course' ? { title: 'draft' } : undefined) },
      [{ get: () => ({ title: 'v1' }) }, { get: () => ({ title: 'v2' }) }],
    );
    expect(await firestoreMediaStore(db).readCourseObjects('c')).toEqual([
      { title: 'live' },
      { title: 'draft' },
      { title: 'v1' },
      { title: 'v2' },
    ]);
  });

  it('leaves out a live document or draft that is not there', async () => {
    const { db } = dbWith({ exists: false }, { exists: false }, []);
    expect(await firestoreMediaStore(db).readCourseObjects('c')).toEqual([]);
  });
});
