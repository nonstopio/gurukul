import { DEFAULT_ORG_CONFIG } from '@gurukul/schema';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  docs: new Map<string, unknown>(),
  queue: [] as Array<Array<{ id: string; data: () => unknown }>>,
  queries: [] as unknown[][],
  count: 0,
  fail: false,
}));

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...path: string[]) => ({ collection: path.join('/') }),
  doc: (_db: unknown, ...path: string[]) => ({ path: path.join('/') }),
  documentId: () => '__name__',
  getCountFromServer: async (q: { parts?: unknown[] }) => {
    if (q.parts) store.queries.push(q.parts);
    return { data: () => ({ count: store.count }) };
  },
  getDoc: async (ref: { path: string }) => ({
    exists: () => store.docs.has(ref.path),
    data: () => store.docs.get(ref.path),
  }),
  getDocs: async (q: { parts: unknown[] }) => {
    store.queries.push(q.parts);
    if (store.fail) {
      store.fail = false;
      throw new Error('offline');
    }
    const docs = store.queue.shift() ?? [];
    return { docs, empty: docs.length === 0 };
  },
  limit: (n: number) => ({ limit: n }),
  orderBy: (f: string, d?: string) => ({ orderBy: [f, d] }),
  query: (...parts: unknown[]) => ({ parts }),
  setDoc: async (ref: { path: string }, value: object, opts?: { merge?: boolean }) => {
    store.docs.set(
      ref.path,
      opts?.merge ? { ...(store.docs.get(ref.path) as object), ...value } : value,
    );
  },
  runTransaction: async (
    _db: unknown,
    run: (tx: {
      get: (ref: { path: string }) => Promise<{ exists: () => boolean; data: () => unknown }>;
      set: (ref: { path: string }, value: unknown) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<void>,
  ) => {
    const writes: Array<() => void> = [];
    await run({
      get: async (ref) => ({
        exists: () => store.docs.has(ref.path),
        data: () => store.docs.get(ref.path),
      }),
      set: (ref, value) => writes.push(() => store.docs.set(ref.path, value)),
      delete: (ref) => writes.push(() => store.docs.delete(ref.path)),
    });
    writes.forEach((w) => w());
  },
  startAfter: (...v: unknown[]) => ({ startAfter: v }),
  where: (f: string, op: string, v: unknown) => ({ where: [f, op, v] }),
}));

import { listing, makeCourse } from './fake-data';
import { firebaseConsoleData } from '../src/console/firebase';

const data = firebaseConsoleData({} as never);
const ts = (ms: number) => ({ toDate: () => new Date(ms), toMillis: () => ms });
const d = (id: string, v: unknown) => ({ id, data: () => v });
const user = (n: number) =>
  d(`u${n}`, {
    email: `u${n}@nonstopio.com`,
    displayName: `U${n}`,
    teamIds: ['qa'],
    roles: ['learner', 'educator'],
    grantedCourseIds: ['git'],
    createdAt: ts(5),
  });

beforeEach(() => {
  store.docs.clear();
  store.queue = [];
  store.queries = [];
  store.count = 0;
});

describe('stats and config', () => {
  it('parses stats documents, filling defaults when they do not exist yet', async () => {
    expect(await data.orgStats()).toMatchObject({ started: 0, weekly: {} });
    store.docs.set('stats/org', { started: 4, weekly: { '2026-W44': 9 } });
    expect(await data.orgStats()).toMatchObject({ started: 4, weekly: { '2026-W44': 9 } });
    expect(await data.courseStats('git')).toMatchObject({ assigned: 0 });
    store.docs.set('stats/course_git', { assigned: 7, chapterCompletions: [5, 3] });
    expect(await data.courseStats('git')).toMatchObject({
      assigned: 7,
      chapterCompletions: [5, 3],
    });
  });

  it('reads the teams list, empty when there is no config or no teams', async () => {
    expect(await data.teams()).toEqual([]);
    store.docs.set('config/org', {});
    expect(await data.teams()).toEqual([]);
    store.docs.set('config/org', { teams: ['QA', 'Dev'] });
    expect(await data.teams()).toEqual(['QA', 'Dev']);
  });

  it('reads org settings over the defaults, and saves the whole document', async () => {
    expect(await data.orgSettings()).toEqual(DEFAULT_ORG_CONFIG);
    store.docs.set('config/org', { domain: 'nonstopio.com', teams: ['QA'] });
    expect(await data.orgSettings()).toMatchObject({
      teams: ['QA'],
      reminders: { enabled: false },
    });
    const settings = {
      domain: 'nonstopio.com',
      teams: ['QA', 'Dev'],
      reminders: { enabled: true },
      signatory: { name: 'Ravi Sample', role: 'Dean' },
    };
    await data.saveOrgSettings(settings);
    // The team names are the Teams page's: saving settings keeps the ones already stored.
    expect(store.docs.get('config/org')).toEqual({ ...settings, teams: ['QA'] });
    expect(await data.orgSettings()).toEqual({ ...settings, teams: ['QA'] });
  });
});

describe('org settings: uploads', () => {
  const base = {
    domain: 'nonstopio.com',
    teams: [],
    reminders: { enabled: false },
    signatory: { name: 'Ravi Sample', role: 'Dean' },
  };

  it('writes uploads only when given, so a stale form cannot drop or invent them', async () => {
    store.docs.set('config/org', { ...base, uploads: { imageMaxKB: 300, pdfMaxKB: 800 } });
    await data.saveOrgSettings(base);
    expect(store.docs.get('config/org')).toMatchObject({
      uploads: { imageMaxKB: 300, pdfMaxKB: 800 },
    });
    await data.saveOrgSettings({ ...base, uploads: { imageMaxKB: 200, pdfMaxKB: 900 } });
    expect(store.docs.get('config/org')).toMatchObject({
      uploads: { imageMaxKB: 200, pdfMaxKB: 900 },
    });
    expect((await data.orgSettings()).uploads).toEqual({ imageMaxKB: 200, pdfMaxKB: 900 });
  });

  it('refuses limits outside the schema', async () => {
    await expect(
      data.saveOrgSettings({ ...base, uploads: { imageMaxKB: 5000, pdfMaxKB: 900 } }),
    ).rejects.toThrow();
  });
});

describe('teams', () => {
  const body = { name: 'Platform', memberEmails: ['a@nonstopio.com'], createdAt: 5 };

  it('lists team documents by name, then names with no document as empty teams', async () => {
    store.docs.set('config/org', { teams: ['Zed', 'platform', 'Quality'] });
    store.queue = [[d('t2', { ...body, name: 'Mobile' }), d('t1', body)]];
    expect(await data.teamList()).toEqual([
      { id: 't2', name: 'Mobile', memberEmails: ['a@nonstopio.com'], createdAt: 5 },
      { id: 't1', ...body },
      { id: 'quality', name: 'Quality', memberEmails: [], createdAt: 0 },
      { id: 'zed', name: 'Zed', memberEmails: [], createdAt: 0 },
    ]);
    store.queue = [[]];
    store.docs.delete('config/org');
    expect(await data.teamList()).toEqual([]);
  });

  it('creates a team and its name together, on the defaults when there is no config', async () => {
    await data.saveTeam({ id: 'platform', ...body, createdBy: 'u1' }, null);
    expect(store.docs.get('teams/platform')).toEqual({ ...body, createdBy: 'u1' });
    expect(store.docs.get('config/org')).toEqual({ ...DEFAULT_ORG_CONFIG, teams: ['Platform'] });
    await expect(data.saveTeam({ id: 'platform', ...body }, null)).rejects.toThrow('already');
  });

  it('renames a team in the name list, ignoring case, and leaves a name it replaces nowhere', async () => {
    store.docs.set('teams/platform', body);
    store.docs.set('config/org', { ...DEFAULT_ORG_CONFIG, teams: ['QA', 'platform'] });
    await data.saveTeam({ id: 'platform', ...body, name: 'Platform & Cloud' }, 'Platform');
    expect(store.docs.get('teams/platform')).toMatchObject({ name: 'Platform & Cloud' });
    expect((store.docs.get('config/org') as { teams: string[] }).teams).toEqual([
      'QA',
      'Platform & Cloud',
    ]);
  });

  it('adopts a name that had no document, without failing on its absence', async () => {
    store.docs.set('config/org', { ...DEFAULT_ORG_CONFIG, teams: ['Platform'] });
    await data.saveTeam({ id: 'platform', ...body }, 'Platform');
    expect(store.docs.get('teams/platform')).toEqual(body);
    expect((store.docs.get('config/org') as { teams: string[] }).teams).toEqual(['Platform']);
  });

  it('keeps a team’s managers, and lets a Manager create without reading the team', async () => {
    const managed = { ...body, managerEmails: ['neha@nonstopio.com'] };
    store.docs.set('teams/platform', body);
    await data.saveTeam({ id: 'platform', ...managed, createdBy: 'u1' }, null, {
      checkTaken: false,
    });
    expect(store.docs.get('teams/platform')).toEqual({ ...managed, createdBy: 'u1' });
    await expect(
      data.saveTeam({ id: 'platform', ...managed }, null, { checkTaken: true }),
    ).rejects.toThrow('already');
  });

  it('reads a Manager’s teams by their lower-cased email, by name', async () => {
    store.queue = [[d('w', { ...body, name: 'Web' }), d('a', { ...body, name: 'Apps' })]];
    expect((await data.managedTeams(' Neha@NonStopIO.com ')).map((t) => t.name)).toEqual([
      'Apps',
      'Web',
    ]);
    expect(store.queries[0]).toEqual([
      { collection: 'teams' },
      { where: ['managerEmails', 'array-contains', 'neha@nonstopio.com'] },
      { limit: 100 },
    ]);
  });

  it('lists published team-limited course summaries, skipping one it cannot read', async () => {
    const summary = {
      ...listing(makeCourse({ id: 'sales' })),
      visibility: 'teams',
      visibleTeamIds: ['sales'],
    };
    store.queue = [[d('sales', summary), d('broken', { title: 1 })]];
    const found = await data.teamLimitedCourses();
    expect(found.map((c) => c.id)).toEqual(['sales']);
    expect(store.queries[0]).toEqual([
      { collection: 'courseSummaries' },
      { where: ['status', '==', 'published'] },
      { where: ['visibility', '==', 'teams'] },
      { limit: 1000 },
    ]);
  });

  it('deletes the document and the name', async () => {
    store.docs.set('teams/platform', body);
    store.docs.set('config/org', { ...DEFAULT_ORG_CONFIG, teams: ['QA', 'Platform'] });
    await data.deleteTeam({ id: 'platform', ...body });
    expect(store.docs.has('teams/platform')).toBe(false);
    expect((store.docs.get('config/org') as { teams: string[] }).teams).toEqual(['QA']);
  });
});

describe('assignments', () => {
  const a = d('a1', {
    email: 'a@nonstopio.com',
    uid: null,
    courseId: 'git',
    dueAt: ts(9),
    assignedAt: ts(3),
    mandatory: true,
    status: 'assigned',
  });
  it('lists one course, or the newest across all, with dates as Date', async () => {
    store.queue = [
      [a],
      [d('a2', { email: 'b@nonstopio.com', courseId: 'sql', status: 'started' })],
    ];
    expect(await data.assignments({ courseId: 'git' })).toEqual([
      {
        id: 'a1',
        email: 'a@nonstopio.com',
        uid: null,
        courseId: 'git',
        dueAt: new Date(9),
        assignedAt: new Date(3),
        mandatory: true,
        status: 'assigned',
      },
    ]);
    expect(store.queries[0]).toContainEqual({ where: ['courseId', '==', 'git'] });
    expect(await data.assignments()).toEqual([
      {
        id: 'a2',
        email: 'b@nonstopio.com',
        uid: null,
        courseId: 'sql',
        dueAt: null,
        assignedAt: null,
        mandatory: false,
        status: 'started',
      },
    ]);
    expect(store.queries[1]).toContainEqual({ orderBy: ['assignedAt', 'desc'] });
  });

  it('reads every pending and every overdue assignment, each once', async () => {
    const now = new Date(10);
    const b = d('a2', { email: 'b@nonstopio.com', uid: 'u2', courseId: 'git', status: 'started' });
    store.queue = [[a], [a, b]];
    expect((await data.openAssignments(now)).map((x) => x.id)).toEqual(['a1', 'a2']);
    expect(store.queries[0]).toContainEqual({ where: ['uid', '==', null] });
    expect(store.queries[1]).toContainEqual({ where: ['status', 'in', ['assigned', 'started']] });
    expect(store.queries[1]).toContainEqual({ where: ['dueAt', '<', now] });
  });

  it('counts every overdue assignment with an aggregation, not loaded rows', async () => {
    const now = new Date(10);
    store.count = 731;
    expect(await data.overdueCount(now)).toBe(731);
    expect(store.queries[0]).toContainEqual({ where: ['status', 'in', ['assigned', 'started']] });
    expect(store.queries[0]).toContainEqual({ where: ['dueAt', '<', now] });
    expect(store.queries[0]).not.toContainEqual({ limit: expect.any(Number) });
  });
});

describe('users', () => {
  it('pages through people, giving a cursor only when more remain', async () => {
    store.queue = [[user(1), user(2), user(3)]];
    const first = await data.usersPage(null, 2);
    expect(first.rows.map((r) => r.uid)).toEqual(['u1', 'u2']);
    expect(first.nextCursor).toBe('u2@nonstopio.com');
    store.queue = [[user(3)]];
    const last = await data.usersPage('u2@nonstopio.com', 2);
    expect(last).toMatchObject({ nextCursor: null });
    expect(store.queries[1]).toContainEqual({ startAfter: ['u2@nonstopio.com'] });
    store.queue = [[]];
    expect(await data.usersPage(null, 2)).toEqual({ rows: [], nextCursor: null });
  });

  it('lists the people who hold a granted role', async () => {
    store.queue = [[user(1)]];
    expect((await data.usersWithRole('educator')).map((u) => u.uid)).toEqual(['u1']);
    expect(store.queries[0]).toContainEqual({ where: ['roles', 'array-contains', 'educator'] });
  });

  it('lists every course, drafts included, skipping one it cannot read', async () => {
    store.queue = [
      [d('a', { ...makeCourse({ id: 'a', status: 'draft' }) }), d('b', { junk: true })],
    ];
    expect((await data.allCourses()).map((c) => c.id)).toEqual(['a']);
    expect(store.queries[0]).toContainEqual({ limit: 100 });
    expect(store.queries[0]).not.toContainEqual(
      expect.objectContaining({ where: expect.anything() }),
    );
  });

  it('fills defaults for a bare profile and counts people', async () => {
    store.queue = [[d('u9', {})]];
    expect((await data.usersPage(null, 5)).rows[0]).toEqual({
      uid: 'u9',
      email: '',
      displayName: '',
      photoURL: null,
      teamIds: [],
      roles: ['learner'],
      grantedCourseIds: [],
      createdAt: null,
    });
    store.count = 148;
    expect(await data.userCount()).toBe(148);
  });

  const fresh = () => firebaseConsoleData({} as never);

  it('finds people by the start of their email, name or any word of their name, email matches first', async () => {
    store.queue = [
      [
        d('u1', { email: 'farhan.ali@nonstopio.com', displayName: 'Farhan Ali' }),
        d('u2', { email: 'ali.k@nonstopio.com', displayName: 'Kabir Mehta' }),
        d('u3', { email: 'zed@nonstopio.com', displayName: 'Zed Ali-Khan' }),
        d('u4', { email: 'tara@nonstopio.com', displayName: 'Tara Iyer' }),
      ],
    ];
    const people = fresh();
    expect((await people.searchUsers('  ALI ')).map((u) => u.uid)).toEqual(['u2', 'u1', 'u3']);
    expect(store.queries[0]).toContainEqual({ orderBy: ['email', undefined] });
    expect(store.queries[0]).toContainEqual({ limit: 500 });
    expect((await people.searchUsers('farhan al')).map((u) => u.uid)).toEqual(['u1']);
    expect(store.queries).toHaveLength(1);
  });

  it('reads everyone again after a few minutes', async () => {
    store.queue = [[user(1)], [user(2)]];
    const people = fresh();
    await people.searchUsers('u1');
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60 * 1000);
    expect((await people.searchUsers('u2')).map((u) => u.uid)).toEqual(['u2']);
    expect(store.queries).toHaveLength(2);
    later.mockRestore();
  });

  it('tries again after a read that failed', async () => {
    const people = fresh();
    store.fail = true;
    await expect(people.searchUsers('u')).rejects.toThrow('offline');
    store.queue = [[user(3)]];
    expect((await people.searchUsers('u3')).map((u) => u.uid)).toEqual(['u3']);
  });

  it('warns when everyone does not fit in the list a name search reads', async () => {
    store.queue = [Array.from({ length: 500 }, (_, i) => user(i))];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fresh().searchUsers('u');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('returns at most 8 people from a search', async () => {
    store.queue = [Array.from({ length: 12 }, (_, i) => user(i))];
    expect(await fresh().searchUsers('u')).toHaveLength(8);
  });

  it('lists a team', async () => {
    store.queue = [[user(2)]];
    expect((await data.usersInTeam('QA'))[0]?.teamIds).toEqual(['qa']);
    expect(store.queries[0]).toContainEqual({ where: ['teamIds', 'array-contains', 'qa'] });
  });

  it('reads profiles by uid in chunks of 30', async () => {
    const uids = Array.from({ length: 31 }, (_, i) => `u${i}`);
    store.queue = [[user(1)], [user(30)]];
    expect((await data.usersByUid(uids)).map((u) => u.uid)).toEqual(['u1', 'u30']);
    expect(store.queries).toHaveLength(2);
    expect(store.queries[1]).toContainEqual({ where: ['__name__', 'in', ['u30']] });
  });
});

describe('recent progress', () => {
  it('reads the 100 most recently active progress documents with their owner', async () => {
    store.queue = [[d('u1_git', { uid: 'u1', courseId: 'git' })]];
    const rows = await data.recentProgress();
    expect(rows.map((r) => [r.uid, r.courseId])).toEqual([['u1', 'git']]);
    expect(store.queries[0]).toContainEqual({ orderBy: ['lastActiveAt', 'desc'] });
    expect(store.queries[0]).toContainEqual({ limit: 100 });
  });
});

describe('course learners', () => {
  it('joins the recorded names to the course progress, newest activity first', async () => {
    store.queue = [
      [d('u1', { displayName: 'Priya Rao' }), d('u2', {})],
      [
        d('u3_git', { uid: 'u3', courseId: 'git' }),
        d('u1_git', { uid: 'u1', courseId: 'git', percent: 40, lastActiveAt: ts(1000) }),
        d('u2_git', { uid: 'u2', courseId: 'git', percent: 90, lastActiveAt: ts(5000) }),
        d('u4_git', { uid: 'u4', courseId: 'git', percent: 5 }),
      ],
    ];
    const rows = await data.courseLearners('git');
    expect(rows.map((r) => [r.uid, r.displayName, r.percent])).toEqual([
      ['u2', '', 90],
      ['u1', 'Priya Rao', 40],
      ['u3', '', 0],
      ['u4', '', 5],
    ]);
    expect(store.queries[0]).toContainEqual({ limit: 100 });
    expect(store.queries[1]).toContainEqual({ where: ['courseId', '==', 'git'] });
  });
});

describe('progress, certificates and known emails', () => {
  it('fetches progress for many people in chunks of 30', async () => {
    const uids = Array.from({ length: 31 }, (_, i) => `u${i}`);
    store.queue = [
      [d('p1', { uid: 'u1', courseId: 'git' })],
      [d('p2', { uid: 'u30', courseId: 'git' })],
    ];
    const rows = await data.progressFor(uids);
    expect(rows.map((r) => r.uid)).toEqual(['u1', 'u30']);
    expect(store.queries).toHaveLength(2);
    store.queue = [];
    expect(await data.progressFor([])).toEqual([]);
  });

  it('lists a person’s certificates', async () => {
    store.queue = [
      [
        d('NSG-1', {
          uid: 'u1',
          learnerName: 'P',
          courseId: 'git',
          courseTitle: 'Git',
          issuedAt: ts(1),
        }),
      ],
    ];
    expect((await data.certificatesFor('u1'))[0]?.id).toBe('NSG-1');
  });

  it('reads every assignment for one email, capped', async () => {
    store.queue = [[d('a1', { email: 'p@nonstopio.com', courseId: 'git', status: 'assigned' })]];
    expect((await data.assignmentsFor('p@nonstopio.com'))[0]).toMatchObject({
      id: 'a1',
      courseId: 'git',
      uid: null,
    });
    expect(store.queries[0]).toEqual([
      { collection: 'assignments' },
      { where: ['email', '==', 'p@nonstopio.com'] },
      { limit: 50 },
    ]);
  });

  it('reads one person’s newest attempts at a Quiz: score, verdict and date only', async () => {
    store.queue = [
      [
        d('a2', {
          uid: 'u1',
          quizId: 'q1',
          score: 0.5,
          passed: true,
          createdAt: ts(9),
          answers: { k1: ['a'] },
        }),
        d('a1', { uid: 'u1', quizId: 'q1' }),
      ],
    ];
    expect(await data.attemptsFor('u1', 'git', 'q1')).toEqual([
      { id: 'a2', quizId: 'q1', score: 0.5, passed: true, at: new Date(9) },
      { id: 'a1', quizId: 'q1', score: 0, passed: false, at: null },
    ]);
    expect(store.queries[0]).toEqual([
      { collection: 'progress/u1_git/attempts' },
      { where: ['uid', '==', 'u1'] },
      { where: ['quizId', '==', 'q1'] },
      { orderBy: ['createdAt', 'desc'] },
      { limit: 10 },
    ]);
  });

  it('finds who has signed in and who already holds EVERY selected course', async () => {
    store.queue = [
      [d('u1', { email: 'a@nonstopio.com' })],
      [d('x', { email: 'a@nonstopio.com' }), d('y', { email: 'b@nonstopio.com' })],
      [d('z', { email: 'a@nonstopio.com' })],
    ];
    const known = await data.knownEmails(['a@nonstopio.com', 'b@nonstopio.com'], ['git', 'sql']);
    expect([...known.signedIn]).toEqual(['a@nonstopio.com']);
    expect([...known.assigned]).toEqual(['a@nonstopio.com']);
    expect(known.byCourse).toEqual({
      git: new Set(['a@nonstopio.com', 'b@nonstopio.com']),
      sql: new Set(['a@nonstopio.com']),
    });
    expect(await data.knownEmails([], ['git'])).toEqual({
      signedIn: new Set(),
      assigned: new Set(),
      byCourse: { git: new Set() },
    });
  });

  it('reads a page of audit entries and resolves people to names once', async () => {
    store.docs.set('users/boss', { email: 'boss@nonstopio.com', displayName: 'Boss' });
    store.docs.set('users/dev', { email: 'dev@nonstopio.com', displayName: '' });
    store.queue = [
      [
        d('a1', {
          action: 'roles.set',
          by: 'boss',
          target: 'dev',
          detail: { educator: true },
          at: ts(9),
        }),
        d('a2', { action: 'course.publish', by: 'boss', target: 'git' }),
        d('a3', { action: 'roles.set', by: 'gone', target: 'gone2', at: ts(1) }),
        d('a4', { action: 'assign', by: 'boss', at: ts(0) }),
      ],
    ];
    const page = await data.auditPage(null, 3);
    expect(store.queries[0]).toContainEqual({ orderBy: ['at', 'desc'] });
    expect(store.queries[0]).toContainEqual({ limit: 4 });
    expect(page.rows.map((r) => [r.by, r.target, r.detail, r.at?.getTime() ?? null])).toEqual([
      ['Boss', 'dev@nonstopio.com', { educator: true }, 9],
      ['Boss', 'git', {}, null],
      ['gone', 'gone2', {}, 1],
    ]);
    expect(page.nextCursor).toEqual({ at: new Date(1), id: 'a3' });
  });

  it('counts the audit trail with an aggregation', async () => {
    store.count = 31;
    expect(await data.auditCount()).toBe(31);
  });

  it('continues after a cursor, and ends when the last page is short', async () => {
    store.docs.set('users/boss', { email: 'boss@nonstopio.com', displayName: 'Boss' });
    store.queue = [
      [d('a5', { action: 'assign', by: 'boss', at: ts(5) })],
      [d('a6', { action: 'assign', by: 'boss' })],
    ];
    const cursor = { at: new Date(7), id: 'a4' };
    const page = await data.auditPage(cursor, 3);
    expect(store.queries[0]).toContainEqual({ startAfter: [cursor.at, 'a4'] });
    expect(page.nextCursor).toBeNull();
    expect((await data.auditPage(null, 1)).nextCursor).toBeNull();
  });
});
