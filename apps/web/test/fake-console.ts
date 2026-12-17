import { vi } from 'vitest';
import { courseStatsSchema, orgStatsSchema } from '@gurukul/schema';
import { DEFAULT_ORG_CONFIG } from '@gurukul/schema';
import { teamId } from '@gurukul/schema';
import type { CourseListing, CourseStats, OrgConfig, OrgStats, Team } from '@gurukul/schema';
import type { Course } from '@gurukul/schema';
import type { ProgressRow } from '../src/data/types';
import { makeCourse } from './fake-data';
import type {
  ConsoleData,
  ConsoleService,
  AssignmentFull,
  AuditRow,
  CourseLearner,
  TeamReport,
  UserRow,
} from '../src/console/types';

export const userRow = (n: number, over: Partial<UserRow> = {}): UserRow => ({
  uid: `u${n}`,
  email: `user${n}@nonstopio.com`,
  displayName: `User ${n}`,
  photoURL: null,
  teamIds: [],
  roles: ['learner'],
  grantedCourseIds: [],
  createdAt: null,
  ...over,
});

export function fakeConsole(
  init: {
    users?: UserRow[];
    assignments?: AssignmentFull[];
    /** Pending and overdue assignments past the newest ones; defaults to those among `assignments`. */
    open?: AssignmentFull[];
    org?: Partial<OrgStats>;
    course?: Partial<CourseStats>;
    teams?: string[];
    /** Teams with members for the Teams page and Assign; defaults to `teams` as empty teams. */
    teamList?: Team[];
    count?: number;
    team?: UserRow[];
    found?: UserRow[];
    audit?: AuditRow[];
    /** Newest-active progress documents, for the failed-twice list. */
    recent?: Array<ProgressRow & { uid: string }>;
    settings?: Partial<OrgConfig>;
    /** Every course the Roles screen can grant, drafts included; defaults to one published course. */
    courses?: Course[];
    /** Who started the course, for an Educator's analytics. */
    learners?: CourseLearner[];
    /** Published team-limited course summaries a Manager may assign; none by default. */
    teamLimited?: CourseListing[];
    /** The teams a Manager manages; defaults to those in `teamList` that list priya@nonstopio.com. */
    managed?: Team[];
    /** What `teamReport` answers; defaults to an empty report on the asked team. */
    report?: TeamReport;
  } = {},
) {
  const users = init.users ?? [];
  const data: ConsoleData = {
    orgStats: vi.fn().mockResolvedValue(orgStatsSchema.parse(init.org ?? {})),
    courseStats: vi.fn().mockResolvedValue(courseStatsSchema.parse(init.course ?? {})),
    courseLearners: vi.fn().mockResolvedValue(init.learners ?? []),
    assignments: vi.fn().mockResolvedValue(init.assignments ?? []),
    openAssignments: vi.fn(async (now: Date) =>
      (init.open ?? init.assignments ?? []).filter(
        (a) =>
          a.uid === null ||
          (a.status !== 'completed' && a.dueAt !== null && a.dueAt.getTime() < now.getTime()),
      ),
    ),
    overdueCount: vi.fn(
      async (now: Date) =>
        (init.open ?? init.assignments ?? []).filter(
          (a) => a.status !== 'completed' && a.dueAt !== null && a.dueAt.getTime() < now.getTime(),
        ).length,
    ),
    usersPage: vi.fn().mockResolvedValue({ rows: users, nextCursor: null }),
    userCount: vi.fn().mockResolvedValue(init.count ?? users.length),
    recentProgress: vi.fn(async () => init.recent ?? []),
    progressFor: vi.fn().mockResolvedValue([]),
    certificatesFor: vi.fn().mockResolvedValue([]),
    assignmentsFor: vi.fn(async (email: string) =>
      (init.assignments ?? []).filter((a) => a.email === email),
    ),
    attemptsFor: vi.fn().mockResolvedValue([]),
    searchUsers: vi.fn().mockResolvedValue(init.found ?? []),
    usersInTeam: vi.fn().mockResolvedValue(init.team ?? []),
    usersByUid: vi.fn(async (uids: string[]) =>
      [...users, ...(init.team ?? []), ...(init.found ?? [])].filter((u) => uids.includes(u.uid)),
    ),
    usersWithRole: vi.fn(async (role: string) => users.filter((u) => u.roles.includes(role))),
    allCourses: vi.fn(async () => init.courses ?? [makeCourse()]),
    knownEmails: vi
      .fn()
      .mockResolvedValue({ signedIn: new Set(), assigned: new Set(), byCourse: {} }),
    teams: vi.fn().mockResolvedValue(init.teams ?? []),
    auditCount: vi.fn().mockResolvedValue((init.audit ?? []).length),
    auditPage: vi.fn().mockResolvedValue({ rows: init.audit ?? [], nextCursor: null }),
    orgSettings: vi.fn().mockResolvedValue({ ...DEFAULT_ORG_CONFIG, ...init.settings }),
    saveOrgSettings: vi.fn().mockResolvedValue(undefined),
    teamList: vi.fn(
      async () =>
        init.teamList ??
        (init.teams ?? []).map((name) => ({
          id: teamId(name),
          name,
          memberEmails: [],
          createdAt: 0,
        })),
    ),
    saveTeam: vi.fn().mockResolvedValue(undefined),
    deleteTeam: vi.fn().mockResolvedValue(undefined),
    teamLimitedCourses: vi.fn(async () => init.teamLimited ?? []),
    managedTeams: vi.fn(
      async (email: string) =>
        init.managed ??
        (init.teamList ?? []).filter((t) => (t.managerEmails ?? []).includes(email)),
    ),
  };
  const service: ConsoleService = {
    assignCourses: vi.fn().mockResolvedValue({
      summary: { signedIn: 1, newInvites: 1, alreadyAssigned: 0, rejected: [] },
      assigned: 2,
      notified: 0,
      failed: [],
    }),
    setRoles: vi.fn().mockResolvedValue({ roles: ['learner', 'educator'] }),
    resetCooldown: vi.fn().mockResolvedValue(undefined),
    remindLearners: vi.fn().mockResolvedValue({ sent: 1, skipped: 0 }),
    teamReport: vi.fn(
      async ({ teamId: id }: { teamId: string }) =>
        init.report ?? { teamId: id, name: id, members: [] },
    ),
    updateAssignment: vi.fn(
      async ({ assignmentId, dueAt }: { assignmentId: string; dueAt: number | null }) => ({
        assignmentId,
        dueAt,
      }),
    ),
    removeAssignment: vi.fn(async ({ assignmentId }: { assignmentId: string }) => ({
      assignmentId,
    })),
    revokeCertificate: vi.fn().mockResolvedValue(undefined),
    listEmailTemplates: vi.fn().mockResolvedValue([
      {
        id: 'assigned',
        name: 'Course assigned',
        when: 'An Admin assigns a course.',
        subject: 'New course on NonStop Gurukul: Sample course',
        body: 'Hello,\n\nYou have been assigned a course.',
        html: '<html><head></head><body><p>You have been assigned a course.</p></body></html>',
      },
      {
        id: 'revoked',
        name: 'Certificate revoked',
        when: 'An Admin revokes a certificate.',
        subject: 'Your certificate was revoked',
        body: 'Hello,\n\nRevoked.',
        html: '<p>Revoked.</p>',
      },
    ]),
    sendTestEmail: vi
      .fn()
      .mockImplementation(async ({ recipients }: { recipients: string[] }) => ({ to: recipients })),
  };
  return { data, service };
}
