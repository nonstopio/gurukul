import type { ChangelogEntry } from '../types';

export default {
  date: '2026-12-17',
  id: 'GH-202',
  title: 'Managers can assign courses made for other teams to their own',
  area: 'ADMIN',
  kind: 'feature',
  why:
    'A course limited to one team never showed up for the Manager of another, so a team lead ' +
    'who wanted the same course for their people had to ask its author or an Admin to open it ' +
    'first. Picking the course and the team is now decision enough.',
  detail: [
    'Assign to my teams lists every published course limited to teams, not only the ones you are on.',
    'Assigning such a course to your team opens it to that team; the course’s access card in Studio shows the team added, and the audit trail records who added it.',
    'Staff-only courses and the Educator course still cannot be assigned by a Manager.',
  ],
} satisfies ChangelogEntry;
