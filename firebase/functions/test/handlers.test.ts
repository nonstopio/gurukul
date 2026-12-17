import { describe, expect, it, vi } from 'vitest';
import {
  handleAssignCourses,
  handleListEmailTemplates,
  handleRemindLearners,
  handleSendTestEmail,
  handleResetCooldown,
  handleCheckAnswer,
  handleGradeAttempt,
  handleRevokeCertificate,
  handleArchiveCourse,
  handleSetCourseAccess,
  handleCreateCourse,
  handlePublishCourse,
  handleRollbackCourse,
  handleRemoveAssignment,
  handleTeamReport,
  handleUpdateAssignment,
} from '../src/handlers.js';
import type { TeamReportStore } from '../src/team-report.js';
import type { CourseStore } from '../src/courses.js';
import type { AuthedRequest } from '../src/handlers.js';
import type { GradingStore } from '../src/grading.js';
import { answerKey, course, progress, ts } from './fixtures.js';

/** What a verified Google sign-in adds to an ID token; every callable requires it. */
const GOOGLE = { email_verified: true, firebase: { sign_in_provider: 'google.com' } };

const learner = (over: object = {}): AuthedRequest => ({
  auth: {
    uid: 'u',
    token: {
      email: 'u@nonstopio.com',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    },
  },
  data: {},
  ...over,
});
const store = (over: object = {}): GradingStore => ({
  getCourse: vi.fn().mockResolvedValue(course()),
  getTeamIds: vi.fn().mockResolvedValue([]),
  getAnswers: vi.fn().mockResolvedValue(answerKey),
  getProgress: vi.fn().mockResolvedValue(progress()),
  recordAttempt: vi.fn().mockResolvedValue({
    attemptId: 'a1',
    update: { best: 1, passed: true, attempts: 1 },
  }),
  ...over,
});
const check = { courseId: 'git-basics', quizId: 'pk', questionId: 'q1', selected: ['a'] };

describe('learner callables sign-in check', () => {
  const calls = [
    (r: AuthedRequest) => handleCheckAnswer(r, store()),
    (r: AuthedRequest) => handleGradeAttempt(r, store(), () => 0),
  ];
  it.each(calls.map((c, i) => [i, c] as const))(
    'callable %i needs a NonStop Google sign-in',
    async (_i, call) => {
      await expect(call(learner({ auth: undefined }))).rejects.toMatchObject({
        code: 'AUTH_1001',
      });
      const tokens = [
        {
          email: 'u@gmail.com',
          email_verified: true,
          firebase: { sign_in_provider: 'google.com' },
        },
        {
          email: 'u@nonstopio.com',
          email_verified: false,
          firebase: { sign_in_provider: 'google.com' },
        },
        {
          email: 'u@nonstopio.com',
          email_verified: true,
          firebase: { sign_in_provider: 'password' },
        },
        { email: 'u@nonstopio.com', email_verified: true },
      ];
      for (const token of tokens) {
        await expect(call(learner({ auth: { uid: 'u', token } }))).rejects.toMatchObject({
          code: 'AUTH_1002',
        });
      }
    },
  );
});

describe('handleCheckAnswer', () => {
  it('answers for a signed-in learner', async () => {
    expect(await handleCheckAnswer(learner({ data: check }), store())).toMatchObject({
      correct: true,
    });
  });

  it('lets grading failures surface as ApiExceptions and rethrows others', async () => {
    await expect(handleCheckAnswer(learner({ data: undefined }), store())).rejects.toMatchObject({
      code: 'VAL_1001',
    });
    await expect(handleCheckAnswer(learner({ data: 'x' }), store())).rejects.toMatchObject({
      code: 'VAL_1001',
    });
    const boom = store({ getCourse: vi.fn().mockRejectedValue(new Error('boom')) });
    await expect(handleCheckAnswer(learner({ data: check }), boom)).rejects.toThrow('boom');
  });
});

describe('staff and course visibility in the grading callables', () => {
  const staffOnly = () =>
    store({
      getCourse: vi
        .fn()
        .mockResolvedValue({ ...course(), visibility: 'staff', visibleTeamIds: [] }),
    });
  const withToken = (claims: object, data: object) => {
    const r = learner({ data });
    return {
      ...r,
      auth: { ...r.auth, token: { ...(r.auth?.token as object), ...claims } },
    } as AuthedRequest;
  };
  it('refuses a learner on a staff course and lets an Educator or Admin in', async () => {
    await expect(handleCheckAnswer(learner({ data: check }), staffOnly())).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
    for (const claims of [{ educator: true }, { admin: true }]) {
      expect(await handleCheckAnswer(withToken(claims, check), staffOnly())).toMatchObject({
        correct: true,
      });
    }
    const grade = {
      courseId: 'git-basics',
      quizId: 'pk',
      questionIds: ['q1', 'q2'],
      answers: { q1: ['a'] },
    };
    await expect(
      handleGradeAttempt(learner({ data: grade }), staffOnly(), () => 0),
    ).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
  });
});

describe('handleGradeAttempt', () => {
  const data = {
    courseId: 'git-basics',
    quizId: 'pk',
    questionIds: ['q1', 'q2'],
    answers: { q1: ['a'] },
  };

  it('grades with the caller’s uid and the clock', async () => {
    const s = store();
    const out = await handleGradeAttempt(learner({ data }), s, () => 5);
    expect(out).toMatchObject({ attemptId: 'a1', nextAttemptAt: 5 + 600_000 });
    expect(s.recordAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'u' }),
      expect.any(Function),
    );
  });

  it('carries nextAttemptAt in the error details when cooling down', async () => {
    const prev = { best: 0.5, passed: false, attempts: 1, lastAttemptAt: ts(1000) };
    const s = store({ getProgress: vi.fn().mockResolvedValue(progress(prev)) });
    await expect(handleGradeAttempt(learner({ data }), s, () => 2000)).rejects.toMatchObject({
      code: 'PRK_4001',
      details: { nextAttemptAt: 1000 + 600_000 },
    });
  });
});

describe('handleRevokeCertificate', () => {
  const admin = () => ({
    admin: {
      setRevoked: vi.fn().mockResolvedValue({ uid: 'u', courseTitle: 'Git', changed: true }),
      emailOf: vi.fn().mockResolvedValue('u@example.com'),
      audit: vi.fn().mockResolvedValue(undefined),
    },
    mailer: { send: vi.fn().mockResolvedValue(undefined) },
  });
  const adminCaller = {
    auth: { uid: 'k', token: { ...GOOGLE, email: 'k@nonstopio.com', admin: true } },
    data: { id: 'NSG-GIT-26-0001' },
  };

  it('revokes for an Admin', async () => {
    expect(await handleRevokeCertificate(adminCaller, admin())).toEqual({
      id: 'NSG-GIT-26-0001',
      revoked: true,
    });
  });

  it('needs sign-in, maps domain errors and rethrows others', async () => {
    await expect(handleRevokeCertificate({}, admin())).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(
      handleRevokeCertificate(
        { ...adminCaller, auth: { uid: 'x', token: { ...GOOGLE, email: 'x@nonstopio.com' } } },
        admin(),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_2001' });
    await expect(
      handleRevokeCertificate({ ...adminCaller, data: undefined }, admin()),
    ).rejects.toMatchObject({
      code: 'VAL_1001',
    });
    const base = admin();
    const broken = {
      ...base,
      admin: { ...base.admin, setRevoked: vi.fn().mockRejectedValue(new Error('boom')) },
    };
    await expect(handleRevokeCertificate(adminCaller, broken)).rejects.toThrow('boom');
  });
});

describe('console callables', () => {
  const asAdmin = (data: unknown): AuthedRequest => ({
    auth: {
      uid: 'k',
      token: { ...GOOGLE, email: 'k@nonstopio.com', name: 'Kavya Rao', admin: true },
    },
    data,
  });
  const signedOutRequest: AuthedRequest = { data: {} };
  const learnerReq: AuthedRequest = {
    auth: { uid: 'u', token: { ...GOOGLE, email: 'u@nonstopio.com' } },
    data: { uid: 'u', courseId: 'git', quizId: 'pk', courseIds: ['git'] },
  };

  it('assignCourses signs the caller in, maps a refusal to its code and returns the result', async () => {
    const mailer = { send: vi.fn().mockResolvedValue(undefined) };
    const assignStore = {
      courses: vi.fn().mockResolvedValue({ git: { status: 'published', title: 'Git' } }),
      audiences: vi.fn().mockResolvedValue(new Map()),
      signedInUsers: vi.fn().mockResolvedValue(new Map()),
      existingAssignmentIds: vi.fn().mockResolvedValue(new Set()),
      profileName: vi.fn().mockResolvedValue(null),
      createAssignments: vi.fn().mockResolvedValue([]),
      bumpAssigned: vi.fn().mockResolvedValue(undefined),
      audit: vi.fn().mockResolvedValue(undefined),
      addTeamMembers: vi.fn().mockResolvedValue(undefined),
      teams: vi.fn().mockResolvedValue(new Map()),
      openToTeams: vi.fn().mockResolvedValue(undefined),
    };
    const deps = { store: assignStore, mailer };
    const ok = await handleAssignCourses(
      asAdmin({
        courseIds: ['git'],
        emails: ['a@nonstopio.com'],
        dueAt: null,
        mandatory: false,
        reminder: 'none',
        notify: true,
      }),
      deps,
    );
    expect(ok).toMatchObject({ assigned: 1, notified: 1 });
    // The token's name reaches the assignment, so learners see who assigned the course.
    expect(assignStore.createAssignments).toHaveBeenCalledWith('k', 'Kavya Rao', expect.any(Array));
    expect(assignStore.profileName).not.toHaveBeenCalled();
    await expect(handleAssignCourses(signedOutRequest, deps)).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(handleAssignCourses(learnerReq, deps)).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
    await expect(handleAssignCourses(asAdmin(undefined), deps)).rejects.toMatchObject({
      code: 'VAL_1001',
    });
    assignStore.courses.mockRejectedValueOnce(new Error('boom'));
    await expect(
      handleAssignCourses(
        asAdmin({
          courseIds: ['git'],
          emails: ['a@nonstopio.com'],
          dueAt: null,
          mandatory: false,
          reminder: 'none',
          notify: false,
        }),
        deps,
      ),
    ).rejects.toThrow('boom');
  });

  it('resetCooldown maps its errors', async () => {
    const admin = {
      resetCooldown: vi.fn().mockResolvedValue(true),
      audit: vi.fn().mockResolvedValue(undefined),
    };
    expect(
      await handleResetCooldown(asAdmin({ uid: 'u', courseId: 'git', quizId: 'pk' }), admin),
    ).toEqual({ ok: true });
    await expect(handleResetCooldown(signedOutRequest, admin)).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(handleResetCooldown(learnerReq, admin)).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
    admin.resetCooldown.mockResolvedValueOnce(false);
    await expect(handleResetCooldown(asAdmin(learnerReq.data), admin)).rejects.toMatchObject({
      code: 'PRK_2001',
    });
  });

  it('the email template callables sign in and need an Admin', async () => {
    const mailer = { send: vi.fn().mockResolvedValue(undefined) };
    expect(handleListEmailTemplates(asAdmin({}))).toHaveLength(4);
    expect(() => handleListEmailTemplates(signedOutRequest)).toThrow(
      expect.objectContaining({ code: 'AUTH_1001' }),
    );
    expect(
      await handleSendTestEmail(
        asAdmin({ templateId: 'revoked', recipients: ['k@nonstopio.com'] }),
        { mailer },
      ),
    ).toEqual({ to: ['k@nonstopio.com'] });
    await expect(handleSendTestEmail(signedOutRequest, { mailer })).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(handleSendTestEmail(learnerReq, { mailer })).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
  });

  it('remindLearners uses the clock and maps its errors', async () => {
    const store = {
      forCourse: vi.fn().mockResolvedValue([]),
      forEmails: vi.fn(),
      scheduled: vi.fn(),
      courseTitles: vi.fn(),
      markReminded: vi.fn(),
      markNoticed: vi.fn(),
      teamManagers: vi.fn(),
      team: vi.fn(),
      remindersEnabled: vi.fn(),
      audit: vi.fn().mockResolvedValue(undefined),
    };
    const deps = { store, mailer: { send: vi.fn() } };
    expect(await handleRemindLearners(asAdmin({ courseId: 'git' }), deps, () => 5)).toEqual({
      sent: 0,
      skipped: 0,
    });
    await expect(handleRemindLearners(signedOutRequest, deps, () => 5)).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(handleRemindLearners(learnerReq, deps, () => 5)).rejects.toMatchObject({
      code: 'AUTH_2001',
    });
  });
});

describe('console callables need a verified Google sign-in', () => {
  // An Admin or Manager claim on an email/password or unverified account opens nothing, as in the rules.
  const unverified: AuthedRequest = {
    auth: { uid: 'k', token: { email: 'k@nonstopio.com', admin: true, manager: true } },
    data: {},
  };
  const never = {} as never;

  it.each([
    ['revokeCertificate', () => handleRevokeCertificate(unverified, never)],
    ['assignCourses', () => handleAssignCourses(unverified, never)],
    ['resetCooldown', () => handleResetCooldown(unverified, never)],
    ['remindLearners', () => handleRemindLearners(unverified, never, () => 0)],
    ['listEmailTemplates', async () => handleListEmailTemplates(unverified)],
    ['sendTestEmail', () => handleSendTestEmail(unverified, never)],
    ['teamReport', () => handleTeamReport(unverified, never)],
    ['updateAssignment', () => handleUpdateAssignment(unverified, never, () => 0)],
    ['removeAssignment', () => handleRemoveAssignment(unverified, never)],
  ])('%s refuses it with AUTH_1002', async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ code: 'AUTH_1002' });
  });
});

describe('team callables', () => {
  const asManager = (data: unknown): AuthedRequest => ({
    auth: { uid: 'm', token: { ...GOOGLE, email: 'm@nonstopio.com', manager: true } },
    data,
  });
  const store = (): TeamReportStore => ({
    team: vi.fn().mockResolvedValue({
      id: 'sales',
      name: 'Sales',
      memberEmails: [],
      managerEmails: ['m@nonstopio.com'],
    }),
    assignment: vi.fn().mockResolvedValue({
      id: 'a1',
      email: 'p@nonstopio.com',
      uid: null,
      courseId: 'git',
      status: 'assigned',
      dueAt: null,
      teamId: 'sales',
    }),
    assignmentsFor: vi.fn(),
    profiles: vi.fn(),
    percents: vi.fn(),
    courseTitles: vi.fn(),
    setDueAt: vi.fn().mockResolvedValue(undefined),
    deleteAssignment: vi.fn().mockResolvedValue(undefined),
    audit: vi.fn().mockResolvedValue(undefined),
  });

  it('teamReport, updateAssignment and removeAssignment sign the caller in and pass the request', async () => {
    const s = store();
    expect(await handleTeamReport(asManager({ teamId: 'sales' }), s)).toEqual({
      teamId: 'sales',
      name: 'Sales',
      members: [],
    });
    expect(
      await handleUpdateAssignment(asManager({ assignmentId: 'a1', dueAt: 10 }), s, () => 5),
    ).toEqual({ assignmentId: 'a1', dueAt: 10 });
    await expect(
      handleUpdateAssignment(asManager({ assignmentId: 'a1', dueAt: 4 }), s, () => 5),
    ).rejects.toMatchObject({ code: 'VAL_1002' });
    expect(await handleRemoveAssignment(asManager({ assignmentId: 'a1' }), s)).toEqual({
      assignmentId: 'a1',
    });
    const signedOut: AuthedRequest = { data: {} };
    await expect(handleTeamReport(signedOut, s)).rejects.toMatchObject({ code: 'AUTH_1001' });
    await expect(handleUpdateAssignment(signedOut, s, () => 5)).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
    await expect(handleRemoveAssignment(signedOut, s)).rejects.toMatchObject({
      code: 'AUTH_1001',
    });
  });
});

describe('Studio callables', () => {
  const live = { version: 1, status: 'published', educatorIds: ['u'] };
  const studio = (): CourseStore => ({
    getLive: vi.fn().mockResolvedValue(live),
    getDraft: vi.fn().mockResolvedValue(undefined),
    create: vi.fn().mockResolvedValue(true),
    release: vi.fn().mockResolvedValue(2),
    setStatus: vi.fn().mockResolvedValue(undefined),
    setAccess: vi.fn().mockResolvedValue(undefined),
    audit: vi.fn().mockResolvedValue(undefined),
  });
  const token = {
    email: 'u@nonstopio.com',
    name: 'Uma Iyer',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
    educator: true,
    admin: true,
  };
  const as = (data: unknown) => learner({ auth: { uid: 'u', token }, data });
  const calls = [
    (r: AuthedRequest) => handleCreateCourse(r, studio()),
    (r: AuthedRequest) => handlePublishCourse(r, studio()),
    (r: AuthedRequest) => handleRollbackCourse(r, studio()),
    (r: AuthedRequest) => handleArchiveCourse(r, studio()),
    (r: AuthedRequest) => handleSetCourseAccess(r, studio()),
  ];

  it.each(calls.map((c, i) => [i, c] as const))(
    'callable %i needs a verified NonStop sign-in',
    async (_i, call) => {
      await expect(call(learner({ auth: undefined }))).rejects.toMatchObject({ code: 'AUTH_1001' });
      const bad = { ...token, email_verified: false };
      await expect(call(learner({ auth: { uid: 'u', token: bad } }))).rejects.toMatchObject({
        code: 'AUTH_1002',
      });
    },
  );

  it('runs each operation as the caller', async () => {
    const s = studio();
    expect(
      await handleCreateCourse(as({ title: 'T', slug: 't', level: 'foundation', theme: 'sky' }), s),
    ).toEqual({ courseId: 't' });
    expect(s.create).toHaveBeenCalledWith(
      expect.objectContaining({
        course: expect.objectContaining({ educatorNames: { u: 'Uma Iyer' } }),
      }),
    );
    expect(await handlePublishCourse(as({ courseId: 'c' }), s)).toEqual({ version: 2 });
    expect(await handleRollbackCourse(as({ courseId: 'c', version: 1 }), s)).toEqual({
      version: 2,
    });
    expect(await handleArchiveCourse(as({ courseId: 'c', archived: true }), s)).toEqual({
      status: 'archived',
    });
    expect(
      await handleSetCourseAccess(
        as({ courseId: 'c', visibility: 'staff', visibleTeamIds: [] }),
        s,
      ),
    ).toEqual({ visibility: 'staff', visibleTeamIds: [] });
    await expect(handlePublishCourse(as(undefined), s)).rejects.toMatchObject({ code: 'VAL_1001' });
  });
});
