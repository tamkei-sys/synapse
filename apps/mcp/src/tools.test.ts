/**
 * Tool handler unit tests.
 *
 * The tools are written as pure functions over `(ctx, args)`. We stub
 * just enough of the Drizzle query builder to assert the surface
 * contract: argument shape, workspace scoping, error mapping.
 *
 * Full DB behaviour is covered by the API's drizzle integration in
 * apps/api — there's no need to spin up a separate Postgres here.
 */
import { describe, expect, it } from 'vitest';

import {
  addCommentSchema,
  addDependencySchema,
  auditLogSchema,
  createPbiSchema,
  createProjectSchema,
  createSbiSchema,
  createSprintSchema,
  getOverviewSchema,
  getPbiSchema,
  listCommentsSchema,
  listDependenciesSchema,
  listPbisSchema,
  listProjectsSchema,
  listSbisSchema,
  listSprintsSchema,
  projectPbi,
  projectProject,
  projectSbi,
  projectSprint,
  resolveKeySchema,
  searchSchema,
  sprintMetricsSchema,
  createPageSchema,
  getPageSchema,
  listPagesSchema,
  updatePageTitleSchema,
  movePageSchema,
  trashPageSchema,
  restorePageSchema,
  appendDocSchema,
  setDocSchema,
  linkGithubIssueSchema,
  unlinkGithubIssueSchema,
  resolveCommentSchema,
  reactCommentSchema,
  deleteCommentSchema,
  toggleFavoriteSchema,
  listFavoritesSchema,
  isFavoriteSchema,
  fetchBookmarkSchema,
  createDbSchema,
  getDbSchema,
  listDbsSchema,
  dbAddColumnSchema,
  dbDeleteColumnSchema,
  dbAddRowSchema,
  dbUpdateCellSchema,
  dbReorderRowsSchema,
  dbDeleteRowSchema,
  createChannelSchema,
  listMessagesSchema,
  sendMessageSchema,
  deleteMessageSchema,
  reactMessageSchema,
  listNotificationsSchema,
  markNotificationReadSchema,
  createReminderSchema,
  snoozeReminderSchema,
  listRemindersSchema,
  deleteReminderSchema,
  listMembersSchema,
  listInvitationsSchema,
  inviteMemberSchema,
  cancelInvitationSchema,
  setMemberRoleSchema,
  removeMemberSchema,
  aiAskSchema,
  aiTransformSchema,
  aiSummarizePageSchema,
  aiSynthesizePbiSchema,
  aiSummarizeSprintSchema,
  startCcForPbiSchema,
  listCcSessionsSchema,
  getCcForPbiSchema,
  ToolError,
  updatePbiSchema,
  updatePbiStatusSchema,
  updateSbiSchema,
  BULK_MAX_ITEMS,
  bulkCreatePbis,
  bulkCreatePbisSchema,
  bulkCreateSbis,
  bulkCreateSbisSchema,
  bulkUpdateStatus,
  bulkUpdateStatusSchema,
  getDoc,
  getDocSchema,
  parseHumanKey,
  resolveKeyRefs,
  uploadImage,
  whoami,
  type ToolContext,
} from './tools.js';
import { fakeCaller, fakeDb } from './test-helpers.js';

describe('tool input schemas', () => {
  it('listPbis accepts an optional status', () => {
    expect(listPbisSchema.parse({})).toEqual({});
    expect(listPbisSchema.parse({ status: 'ready' })).toEqual({ status: 'ready' });
  });

  it('listPbis rejects an unknown status', () => {
    expect(() => listPbisSchema.parse({ status: 'wat' })).toThrow();
  });

  it('getPbi requires pbiId', () => {
    expect(() => getPbiSchema.parse({})).toThrow();
    expect(getPbiSchema.parse({ pbiId: 'abc' })).toEqual({ pbiId: 'abc' });
  });

  it('createPbi defaults status to backlog', () => {
    const parsed = createPbiSchema.parse({ title: 'first' });
    expect(parsed.status).toBe('backlog');
    expect(parsed.title).toBe('first');
  });

  it('createPbi rejects empty title', () => {
    expect(() => createPbiSchema.parse({ title: '   ' })).toThrow();
  });

  it('updatePbiStatus enforces enum membership', () => {
    expect(() => updatePbiStatusSchema.parse({ pbiId: 'a', status: 'frozen' })).toThrow();
    expect(updatePbiStatusSchema.parse({ pbiId: 'a', status: 'done' })).toEqual({
      pbiId: 'a',
      status: 'done',
    });
  });
});

describe('PBI patch & create schemas (PBI-97)', () => {
  it('createPbi accepts priority / estimate / links / dueDate', () => {
    const parsed = createPbiSchema.parse({
      title: 'x',
      priority: 'must',
      estimate: 5,
      projectId: 'prj',
      sprintId: 'sp',
      dueDate: '2026-01-01',
    });
    expect(parsed.priority).toBe('must');
    expect(parsed.estimate).toBe(5);
    expect(parsed.projectId).toBe('prj');
  });

  it('createPbi rejects a non-Fibonacci estimate', () => {
    expect(() => createPbiSchema.parse({ title: 'x', estimate: 4 })).toThrow();
  });

  it('updatePbi requires both pbiId and patch', () => {
    expect(() => updatePbiSchema.parse({ patch: {} })).toThrow();
    expect(() => updatePbiSchema.parse({ pbiId: 'a' })).toThrow();
  });

  it('updatePbi allows null to clear links and rejects a bad priority', () => {
    const ok = updatePbiSchema.parse({
      pbiId: 'a',
      patch: { projectId: null, sprintId: null, assigneeIds: [] },
    });
    expect(ok.patch.projectId).toBeNull();
    expect(ok.patch.assigneeIds).toEqual([]);
    expect(() => updatePbiSchema.parse({ pbiId: 'a', patch: { priority: 'urgent' } })).toThrow();
  });
});

describe('audit schema (PBI-103)', () => {
  it('auditLog defaults limit to 20 and rejects an over-cap value', () => {
    expect(auditLogSchema.parse({}).limit).toBe(20);
    expect(auditLogSchema.parse({ limit: 50 }).limit).toBe(50);
    expect(() => auditLogSchema.parse({ limit: 500 })).toThrow();
  });
});

describe('search & resolve schemas (PBI-102)', () => {
  it('search requires a query and defaults the limit to 20', () => {
    expect(() => searchSchema.parse({})).toThrow();
    expect(searchSchema.parse({ query: 'x' }).limit).toBe(20);
    expect(searchSchema.parse({ query: 'x', limit: 5 }).limit).toBe(5);
  });

  it('resolveKey requires a key', () => {
    expect(() => resolveKeySchema.parse({})).toThrow();
    expect(resolveKeySchema.parse({ key: 'PBI-42' })).toEqual({ key: 'PBI-42' });
  });
});

describe('comment schemas (PBI-101)', () => {
  it('addComment requires blockId and a non-empty body', () => {
    expect(() => addCommentSchema.parse({ blockId: 'a' })).toThrow();
    expect(() => addCommentSchema.parse({ blockId: 'a', body: '   ' })).toThrow();
    expect(addCommentSchema.parse({ blockId: 'a', body: 'hi' }).body).toBe('hi');
  });

  it('listComments requires blockId', () => {
    expect(() => listCommentsSchema.parse({})).toThrow();
    expect(listCommentsSchema.parse({ blockId: 'a' })).toEqual({ blockId: 'a' });
  });
});

describe('dependency schemas (PBI-100)', () => {
  it('addDependency requires both blockId and dependsOnId', () => {
    expect(() => addDependencySchema.parse({ blockId: 'a' })).toThrow();
    expect(addDependencySchema.parse({ blockId: 'a', dependsOnId: 'b', note: 'x' }).note).toBe('x');
  });

  it('listDependencies requires blockId', () => {
    expect(() => listDependenciesSchema.parse({})).toThrow();
    expect(listDependenciesSchema.parse({ blockId: 'a' })).toEqual({ blockId: 'a' });
  });
});

describe('project & sprint schemas (PBI-99)', () => {
  it('createProject requires a name and validates status', () => {
    expect(() => createProjectSchema.parse({})).toThrow();
    expect(createProjectSchema.parse({ name: 'P', status: 'in_progress' }).status).toBe(
      'in_progress',
    );
    expect(() => createProjectSchema.parse({ name: 'P', status: 'nope' })).toThrow();
  });

  it('createSprint allows omitting dates (handler applies defaults)', () => {
    expect(createSprintSchema.parse({ name: 'S' })).toEqual({ name: 'S' });
    expect(() => createSprintSchema.parse({ name: 'S', status: 'sprinting' })).toThrow();
  });

  it('sprintMetrics requires sprintId', () => {
    expect(() => sprintMetricsSchema.parse({})).toThrow();
    expect(sprintMetricsSchema.parse({ sprintId: 's' })).toEqual({ sprintId: 's' });
  });
});

describe('SBI schemas (PBI-98)', () => {
  it('createSbi requires both pbiId and title', () => {
    expect(() => createSbiSchema.parse({ title: 'x' })).toThrow();
    expect(() => createSbiSchema.parse({ pbiId: 'p' })).toThrow();
    const ok = createSbiSchema.parse({ pbiId: 'p', title: 'x', estimateHours: 4 });
    expect(ok.estimateHours).toBe(4);
  });

  it('updateSbi enforces the status enum, allows null to clear, and accepts pbiId to re-parent', () => {
    expect(() => updateSbiSchema.parse({ sbiId: 's', patch: { status: 'frozen' } })).toThrow();
    const ok = updateSbiSchema.parse({
      sbiId: 's',
      patch: { status: 'done', assigneeId: null, estimateHours: null, pbiId: 'pbi-123' },
    });
    expect(ok.patch.status).toBe('done');
    expect(ok.patch.assigneeId).toBeNull();
    expect(ok.patch.pbiId).toBe('pbi-123');
  });
});

describe('discovery schemas (PBI-96)', () => {
  it('listProjects / listSprints / getOverview take no args', () => {
    expect(listProjectsSchema.parse({})).toEqual({});
    expect(listSprintsSchema.parse({})).toEqual({});
    expect(getOverviewSchema.parse({})).toEqual({});
  });

  it('listSbis requires pbiId', () => {
    expect(() => listSbisSchema.parse({})).toThrow();
    expect(listSbisSchema.parse({ pbiId: 'p1' })).toEqual({ pbiId: 'p1' });
  });
});

describe('projections enrich block output (PBI-96)', () => {
  const updatedAt = '2026-01-01T00:00:00.000Z';

  it('projectPbi exposes key, priority, estimate, and project/sprint links', () => {
    const out = projectPbi({
      id: 'b1',
      updatedAt,
      props: {
        title: 'A',
        status: 'in_progress',
        priority: 'must',
        estimate: 5,
        assigneeIds: ['u1'],
        projectId: 'prj1',
        sprintId: 'sp1',
        number: 96,
      },
    }) as Record<string, unknown>;
    expect(out.key).toBe('PBI-96');
    expect(out.priority).toBe('must');
    expect(out.estimate).toBe(5);
    expect(out.assigneeIds).toEqual(['u1']);
    expect(out.projectId).toBe('prj1');
    expect(out.sprintId).toBe('sp1');
  });

  it('projectPbi defaults priority/status and omits absent optional fields', () => {
    const out = projectPbi({ id: 'b2', updatedAt, props: { title: 'B' } }) as Record<string, unknown>;
    expect(out.priority).toBe('should');
    expect(out.status).toBe('backlog');
    expect('key' in out).toBe(false);
    expect('projectId' in out).toBe(false);
    expect('assigneeIds' in out).toBe(false);
  });

  it('projectProject / projectSprint / projectSbi derive their human keys', () => {
    const prj = projectProject({
      id: 'p',
      updatedAt,
      props: { name: 'P', status: 'in_progress', number: 11 },
    }) as Record<string, unknown>;
    expect(prj.key).toBe('PRJ-11');

    const sp = projectSprint({
      id: 's',
      updatedAt,
      props: { name: 'S', startDate: '2026-01-01', endDate: '2026-01-14', number: 3 },
    }) as Record<string, unknown>;
    expect(sp.key).toBe('SP-3');
    expect(sp.endDate).toBe('2026-01-14');

    const sbi = projectSbi({
      id: 'x',
      updatedAt,
      props: { title: 'X', status: 'review', estimateHours: 4, pbiId: 'b1', number: 162 },
    }) as Record<string, unknown>;
    expect(sbi.key).toBe('SBI-162');
    expect(sbi.status).toBe('review');
    expect(sbi.estimateHours).toBe(4);
  });

  it('projectPbi surfaces a linked github issue (PBI-122)', () => {
    const out = projectPbi({
      id: 'b3',
      updatedAt,
      props: {
        title: 'C',
        number: 122,
        github: { owner: 'octocat', repo: 'hello', issueNumber: 7, state: 'open', syncedAt: updatedAt },
      },
    }) as Record<string, unknown>;
    expect(out.github).toEqual({
      owner: 'octocat',
      repo: 'hello',
      issueNumber: 7,
      state: 'open',
      syncedAt: updatedAt,
    });
  });
});

describe('ToolError', () => {
  it('carries an error code', () => {
    const e = new ToolError('NOT_FOUND', 'missing');
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe('missing');
    expect(e).toBeInstanceOf(Error);
  });
});

describe('page tool schemas', () => {
  it('createPage defaults title to Untitled and allows a parent', () => {
    expect(createPageSchema.parse({})).toEqual({ title: 'Untitled' });
    expect(createPageSchema.parse({ title: 'Spec', parentPageId: 'p1' })).toEqual({
      title: 'Spec',
      parentPageId: 'p1',
    });
  });

  it('createPage rejects a blank title', () => {
    expect(() => createPageSchema.parse({ title: '   ' })).toThrow();
  });

  it('getPage / trashPage / restorePage require pageId', () => {
    expect(() => getPageSchema.parse({})).toThrow();
    expect(getPageSchema.parse({ pageId: 'p1' })).toEqual({ pageId: 'p1' });
    expect(() => trashPageSchema.parse({})).toThrow();
    expect(() => restorePageSchema.parse({})).toThrow();
  });

  it('updatePageTitle requires pageId and a non-empty title', () => {
    expect(() => updatePageTitleSchema.parse({ pageId: 'p1' })).toThrow();
    expect(() => updatePageTitleSchema.parse({ pageId: 'p1', title: '  ' })).toThrow();
    expect(updatePageTitleSchema.parse({ pageId: 'p1', title: 'New' })).toEqual({
      pageId: 'p1',
      title: 'New',
    });
  });

  it('movePage accepts an optional or null newParentId', () => {
    expect(movePageSchema.parse({ pageId: 'p1' })).toEqual({ pageId: 'p1' });
    expect(movePageSchema.parse({ pageId: 'p1', newParentId: null })).toEqual({
      pageId: 'p1',
      newParentId: null,
    });
    expect(movePageSchema.parse({ pageId: 'p1', newParentId: 'p2' })).toEqual({
      pageId: 'p1',
      newParentId: 'p2',
    });
  });

  it('listPages takes no input', () => {
    expect(listPagesSchema.parse({})).toEqual({});
  });

  it('appendDoc / setDoc take blockId (or legacy pageId) and non-empty markdown', () => {
    expect(() => appendDocSchema.parse({ blockId: 'b' })).toThrow();
    expect(() => appendDocSchema.parse({ blockId: 'b', markdown: '' })).toThrow();
    // a target is required — markdown alone is not enough
    expect(() => appendDocSchema.parse({ markdown: '# H' })).toThrow();
    expect(appendDocSchema.parse({ blockId: 'b', markdown: '# H' })).toEqual({
      blockId: 'b',
      markdown: '# H',
    });
    // pageId stays accepted as the pages-only-era alias
    expect(appendDocSchema.parse({ pageId: 'p', markdown: '# H' })).toEqual({
      pageId: 'p',
      markdown: '# H',
    });
    expect(() => setDocSchema.parse({ blockId: 'b' })).toThrow();
    expect(setDocSchema.parse({ blockId: 'b', markdown: 'x' })).toEqual({
      blockId: 'b',
      markdown: 'x',
    });
  });
});

describe('GitHub issue linking schemas (PBI-122)', () => {
  it('linkGithubIssue requires pbiId/owner/repo/issueNumber', () => {
    expect(() => linkGithubIssueSchema.parse({ pbiId: 'a', owner: 'o', repo: 'r' })).toThrow();
    const ok = linkGithubIssueSchema.parse({
      pbiId: 'a',
      owner: 'octocat',
      repo: 'hello',
      issueNumber: 7,
    });
    expect(ok.issueNumber).toBe(7);
  });

  it('linkGithubIssue rejects a non-positive or non-integer issueNumber', () => {
    expect(() =>
      linkGithubIssueSchema.parse({ pbiId: 'a', owner: 'o', repo: 'r', issueNumber: 0 }),
    ).toThrow();
    expect(() =>
      linkGithubIssueSchema.parse({ pbiId: 'a', owner: 'o', repo: 'r', issueNumber: 1.5 }),
    ).toThrow();
  });

  it('linkGithubIssue constrains state to open/closed', () => {
    expect(() =>
      linkGithubIssueSchema.parse({
        pbiId: 'a',
        owner: 'o',
        repo: 'r',
        issueNumber: 1,
        state: 'merged',
      }),
    ).toThrow();
    expect(
      linkGithubIssueSchema.parse({
        pbiId: 'a',
        owner: 'o',
        repo: 'r',
        issueNumber: 1,
        state: 'closed',
      }).state,
    ).toBe('closed');
  });

  it('unlinkGithubIssue requires pbiId', () => {
    expect(() => unlinkGithubIssueSchema.parse({})).toThrow();
    expect(unlinkGithubIssueSchema.parse({ pbiId: 'a' })).toEqual({ pbiId: 'a' });
  });
});

describe('comment lifecycle schemas (PBI-127)', () => {
  it('resolveComment requires commentId and defaults resolved to true', () => {
    expect(() => resolveCommentSchema.parse({})).toThrow();
    expect(resolveCommentSchema.parse({ commentId: 'c1' })).toEqual({
      commentId: 'c1',
      resolved: true,
    });
    expect(resolveCommentSchema.parse({ commentId: 'c1', resolved: false }).resolved).toBe(false);
  });

  it('reactComment constrains emoji to the five allowed', () => {
    expect(reactCommentSchema.parse({ commentId: 'c1', emoji: '👍' }).emoji).toBe('👍');
    expect(() => reactCommentSchema.parse({ commentId: 'c1', emoji: '❤️' })).toThrow();
    expect(() => reactCommentSchema.parse({ commentId: 'c1' })).toThrow();
  });

  it('deleteComment requires commentId', () => {
    expect(() => deleteCommentSchema.parse({})).toThrow();
    expect(deleteCommentSchema.parse({ commentId: 'c1' })).toEqual({ commentId: 'c1' });
  });
});

describe('favorite & bookmark schemas (PBI-126)', () => {
  it('toggleFavorite / isFavorite require pageId', () => {
    expect(() => toggleFavoriteSchema.parse({})).toThrow();
    expect(toggleFavoriteSchema.parse({ pageId: 'p1' })).toEqual({ pageId: 'p1' });
    expect(() => isFavoriteSchema.parse({})).toThrow();
    expect(isFavoriteSchema.parse({ pageId: 'p1' })).toEqual({ pageId: 'p1' });
  });

  it('listFavorites takes no input', () => {
    expect(listFavoritesSchema.parse({})).toEqual({});
  });

  it('fetchBookmark requires a valid URL within length', () => {
    expect(() => fetchBookmarkSchema.parse({})).toThrow();
    expect(() => fetchBookmarkSchema.parse({ url: 'not-a-url' })).toThrow();
    expect(fetchBookmarkSchema.parse({ url: 'https://example.com' }).url).toBe(
      'https://example.com',
    );
  });
});

describe('user-defined DB schemas (PBI-121)', () => {
  it('createDb accepts an optional title (columns validated by the block schema)', () => {
    expect(createDbSchema.parse({})).toEqual({});
    expect(createDbSchema.parse({ title: 'Tasks' }).title).toBe('Tasks');
  });

  it('getDb / dbDeleteRow require their id; listDbs takes none', () => {
    expect(() => getDbSchema.parse({})).toThrow();
    expect(getDbSchema.parse({ dbId: 'd1' })).toEqual({ dbId: 'd1' });
    expect(listDbsSchema.parse({})).toEqual({});
    expect(() => dbDeleteRowSchema.parse({})).toThrow();
    expect(dbDeleteRowSchema.parse({ rowId: 'r1' })).toEqual({ rowId: 'r1' });
  });

  it('dbAddColumn / dbDeleteColumn require dbId plus the column / columnId', () => {
    expect(() => dbAddColumnSchema.parse({ dbId: 'd1' })).toThrow();
    expect(() => dbDeleteColumnSchema.parse({ dbId: 'd1' })).toThrow();
    expect(dbDeleteColumnSchema.parse({ dbId: 'd1', columnId: 'c1' }).columnId).toBe('c1');
  });

  it('dbAddRow values optional; updateCell allows null; reorder needs >=1 id', () => {
    expect(dbAddRowSchema.parse({ dbId: 'd1' })).toEqual({ dbId: 'd1' });
    expect(dbUpdateCellSchema.parse({ rowId: 'r1', columnId: 'c1', value: null }).value).toBeNull();
    expect(() => dbReorderRowsSchema.parse({ dbId: 'd1', orderedRowIds: [] })).toThrow();
  });
});

describe('chat schemas (PBI-123)', () => {
  it('createChannel requires a name; listMessages requires channelId', () => {
    expect(() => createChannelSchema.parse({})).toThrow();
    expect(createChannelSchema.parse({ name: 'general' }).name).toBe('general');
    expect(() => listMessagesSchema.parse({})).toThrow();
    expect(listMessagesSchema.parse({ channelId: 'ch1' }).channelId).toBe('ch1');
  });

  it('sendMessage requires channelId; body and attachment are optional', () => {
    expect(() => sendMessageSchema.parse({})).toThrow();
    expect(sendMessageSchema.parse({ channelId: 'ch1', body: 'hi' }).body).toBe('hi');
  });

  it('reactMessage allows the six emojis and rejects others', () => {
    expect(reactMessageSchema.parse({ messageId: 'm1', emoji: '❤️' }).emoji).toBe('❤️');
    expect(() => reactMessageSchema.parse({ messageId: 'm1', emoji: '🚀' })).toThrow();
    expect(() => deleteMessageSchema.parse({})).toThrow();
    expect(deleteMessageSchema.parse({ messageId: 'm1' })).toEqual({ messageId: 'm1' });
  });
});

describe('notification & reminder schemas (PBI-124)', () => {
  it('listNotifications options are optional; markRead needs an id', () => {
    expect(listNotificationsSchema.parse({})).toEqual({});
    expect(listNotificationsSchema.parse({ unreadOnly: true }).unreadOnly).toBe(true);
    expect(() => markNotificationReadSchema.parse({})).toThrow();
    expect(markNotificationReadSchema.parse({ notificationId: 'n1' }).notificationId).toBe('n1');
  });

  it('createReminder requires blockId + remindAt; recurrence is constrained', () => {
    expect(() => createReminderSchema.parse({ blockId: 'b1' })).toThrow();
    const ok = createReminderSchema.parse({ blockId: 'b1', remindAt: '2026-06-10T09:00:00Z' });
    expect(ok.remindAt).toBe('2026-06-10T09:00:00Z');
    expect(() =>
      createReminderSchema.parse({ blockId: 'b1', remindAt: 'x', recurrence: 'yearly' }),
    ).toThrow();
  });

  it('snoozeReminder bounds minutes; list/delete shapes', () => {
    expect(() => snoozeReminderSchema.parse({ reminderId: 'r1', minutes: 0 })).toThrow();
    expect(snoozeReminderSchema.parse({ reminderId: 'r1', minutes: 30 }).minutes).toBe(30);
    expect(listRemindersSchema.parse({})).toEqual({});
    expect(() => deleteReminderSchema.parse({})).toThrow();
    expect(deleteReminderSchema.parse({ reminderId: 'r1' })).toEqual({ reminderId: 'r1' });
  });
});

describe('workspace member schemas (PBI-125)', () => {
  it('inviteMember needs a valid email; role excludes owner', () => {
    expect(() => inviteMemberSchema.parse({})).toThrow();
    expect(() => inviteMemberSchema.parse({ email: 'nope' })).toThrow();
    expect(inviteMemberSchema.parse({ email: 'a@b.com', role: 'admin' }).role).toBe('admin');
    expect(() => inviteMemberSchema.parse({ email: 'a@b.com', role: 'owner' })).toThrow();
  });

  it('setMemberRole allows owner..viewer; removeMember needs a userId', () => {
    expect(setMemberRoleSchema.parse({ userId: 'u1', role: 'owner' }).role).toBe('owner');
    expect(() => setMemberRoleSchema.parse({ userId: 'u1', role: 'god' })).toThrow();
    expect(() => removeMemberSchema.parse({})).toThrow();
    expect(removeMemberSchema.parse({ userId: 'u1' })).toEqual({ userId: 'u1' });
  });

  it('cancelInvitation needs an id; the list tools take none', () => {
    expect(() => cancelInvitationSchema.parse({})).toThrow();
    expect(cancelInvitationSchema.parse({ invitationId: 'i1' })).toEqual({ invitationId: 'i1' });
    expect(listMembersSchema.parse({})).toEqual({});
    expect(listInvitationsSchema.parse({})).toEqual({});
  });
});

describe('AI schemas (PBI-128)', () => {
  it('aiAsk requires a prompt; aiTransform constrains mode', () => {
    expect(() => aiAskSchema.parse({})).toThrow();
    expect(aiAskSchema.parse({ prompt: 'hello' }).prompt).toBe('hello');
    expect(aiTransformSchema.parse({ mode: 'summarize' }).mode).toBe('summarize');
    expect(() => aiTransformSchema.parse({ mode: 'translate-all' })).toThrow();
  });

  it('summarizePage/synthesizePbi/summarizeSprint require their ids/source', () => {
    expect(() => aiSummarizePageSchema.parse({})).toThrow();
    expect(aiSummarizePageSchema.parse({ pageId: 'p1' })).toEqual({ pageId: 'p1' });
    expect(() => aiSynthesizePbiSchema.parse({})).toThrow();
    expect(aiSynthesizePbiSchema.parse({ informationSource: 'do X' }).informationSource).toBe('do X');
    expect(() => aiSummarizeSprintSchema.parse({})).toThrow();
    expect(aiSummarizeSprintSchema.parse({ sprintId: 's1' })).toEqual({ sprintId: 's1' });
  });
});

describe('cc session schemas (PBI-129)', () => {
  it('start/get require a pbiId; list takes none', () => {
    expect(() => startCcForPbiSchema.parse({})).toThrow();
    expect(startCcForPbiSchema.parse({ pbiId: 'p1' })).toEqual({ pbiId: 'p1' });
    expect(() => getCcForPbiSchema.parse({})).toThrow();
    expect(getCcForPbiSchema.parse({ pbiId: 'p1' })).toEqual({ pbiId: 'p1' });
    expect(listCcSessionsSchema.parse({})).toEqual({});
  });
});

// ---- human keys as arguments, whoami, bulk writes, HTTP hardening ------------

function ctxWith(queue: unknown[][] = [], extra: Partial<ToolContext> = {}) {
  const { db, calls } = fakeDb(queue);
  const ctx: ToolContext = {
    db,
    workspaceId: 'ws_1',
    userId: 'user_1',
    caller: fakeCaller(),
    ...extra,
  };
  return { ctx, calls };
}

const ULID_A = '01KT5SJDMR0C6F8H3WWSKSJR09';
const ULID_B = '01KT5SJDMR0C6F8H3WWSKSJR10';

describe('parseHumanKey', () => {
  it('recognises the four key families, case-insensitively, and normalises them', () => {
    expect(parseHumanKey('PBI-42')).toEqual({ type: 'pbi', number: '42', key: 'PBI-42' });
    expect(parseHumanKey(' sbi-161 ')).toEqual({ type: 'sbi', number: '161', key: 'SBI-161' });
    expect(parseHumanKey('prj-007')).toEqual({ type: 'project', number: '7', key: 'PRJ-7' });
    expect(parseHumanKey('SP-3')).toEqual({ type: 'sprint', number: '3', key: 'SP-3' });
  });

  it('never mistakes a block id or free text for a key', () => {
    expect(parseHumanKey(ULID_A)).toBeNull();
    expect(parseHumanKey('PBI-')).toBeNull();
    expect(parseHumanKey('PBI-4a')).toBeNull();
    expect(parseHumanKey('see PBI-42')).toBeNull();
    expect(parseHumanKey('PAGE-1')).toBeNull();
  });
});

describe('resolveKeyRefs', () => {
  it('passes block ids through without a query and returns the same object', async () => {
    const { ctx, calls } = ctxWith();
    const args = { pbiId: ULID_A, patch: { sprintId: ULID_B } };
    expect(await resolveKeyRefs(ctx, args)).toBe(args);
    expect(calls).toEqual([]);
  });

  it('resolves a key at the top level without mutating the input', async () => {
    const { ctx } = ctxWith([[{ id: ULID_A, type: 'pbi', props: { number: 42 } }]]);
    const args = { pbiId: 'PBI-42', status: 'done' };
    expect(await resolveKeyRefs(ctx, args)).toEqual({ pbiId: ULID_A, status: 'done' });
    expect(args.pbiId).toBe('PBI-42');
  });

  it('resolves keys inside patch and inside items[]', async () => {
    const { ctx } = ctxWith([
      [{ id: ULID_A, type: 'project', props: { number: 9 } }],
      [{ id: ULID_B, type: 'sbi', props: { number: 5 } }],
    ]);
    const out = await resolveKeyRefs(ctx, {
      patch: { projectId: 'PRJ-9', title: 'x' },
      items: [{ blockId: 'SBI-5', status: 'done' }, 'not-an-object'],
    });
    expect(out).toEqual({
      patch: { projectId: ULID_A, title: 'x' },
      items: [{ blockId: ULID_B, status: 'done' }, 'not-an-object'],
    });
  });

  it('looks each distinct key up once', async () => {
    const { ctx, calls } = ctxWith([[{ id: ULID_A, type: 'pbi', props: { number: 1 } }]]);
    const out = await resolveKeyRefs(ctx, { blockId: 'PBI-1', dependsOnId: 'pbi-01' });
    expect(out).toEqual({ blockId: ULID_A, dependsOnId: ULID_A });
    expect(calls.filter((c) => c === 'select')).toHaveLength(1);
  });

  it('leaves non-reference arguments alone even when they look like keys', async () => {
    const { ctx, calls } = ctxWith();
    const args = { key: 'PBI-42', markdown: 'PBI-42', title: 'SBI-1', pageId: 'PBI-42' };
    expect(await resolveKeyRefs(ctx, args)).toBe(args);
    expect(calls).toEqual([]);
  });

  it('rejects a key of the wrong type and reports a missing one', async () => {
    const { ctx } = ctxWith();
    await expect(resolveKeyRefs(ctx, { pbiId: 'SBI-3' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(resolveKeyRefs(ctx, { sprintId: 'PRJ-1' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(resolveKeyRefs(ctx, { pbiId: 'PBI-999' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('list filters & bulk schemas', () => {
  it('listPbis accepts project / sprint / limit filters', () => {
    const parsed = listPbisSchema.parse({ projectId: 'p', sprintId: 's', limit: 10 });
    expect(parsed).toEqual({ projectId: 'p', sprintId: 's', limit: 10 });
    expect(() => listPbisSchema.parse({ limit: 0 })).toThrow();
  });

  it('bulk schemas default dryRun to false and cap the batch size', () => {
    const one = bulkCreateSbisSchema.parse({ pbiId: 'p', items: [{ title: 'a' }] });
    expect(one.dryRun).toBe(false);
    expect(() => bulkCreateSbisSchema.parse({ pbiId: 'p', items: [] })).toThrow();
    const tooMany = Array.from({ length: BULK_MAX_ITEMS + 1 }, (_, i) => ({ title: `t${i}` }));
    expect(() => bulkCreateSbisSchema.parse({ pbiId: 'p', items: tooMany })).toThrow();
    expect(() => bulkCreatePbisSchema.parse({ items: tooMany })).toThrow();
    expect(() => bulkCreatePbisSchema.parse({ items: [{ title: '' }] })).toThrow();
    expect(() => bulkUpdateStatusSchema.parse({ items: [{ blockId: 'b' }] })).toThrow();
  });
});

describe('bulk handlers', () => {
  it('bulkCreateSbis dry run validates the parent and writes nothing', async () => {
    const { ctx, calls } = ctxWith([[{ workspaceId: 'ws_1' }]]);
    const out = await bulkCreateSbis(ctx, {
      pbiId: ULID_A,
      items: [{ title: 'a' }, { title: 'b', estimateHours: 2 }],
      dryRun: true,
    });
    expect(out).toMatchObject({ dryRun: true, wouldCreate: 2 });
    expect(calls).not.toContain('insert');
    expect(calls).not.toContain('transaction');
  });

  it('bulkCreateSbis refuses a parent in another workspace', async () => {
    const { ctx } = ctxWith([[{ workspaceId: 'ws_other' }]]);
    await expect(
      bulkCreateSbis(ctx, { pbiId: ULID_A, items: [{ title: 'a' }], dryRun: false }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('bulkCreatePbis applies the top-level defaults and checks each parent once', async () => {
    const { ctx, calls } = ctxWith([[{ workspaceId: 'ws_1' }], [{ workspaceId: 'ws_1' }]]);
    const out = (await bulkCreatePbis(ctx, {
      projectId: ULID_A,
      items: [
        { title: 'a', status: 'backlog' },
        { title: 'b', status: 'ready', projectId: ULID_B },
      ],
      dryRun: true,
    })) as { items: Array<{ projectId?: string }> };
    expect(out.items.map((i) => i.projectId)).toEqual([ULID_A, ULID_B]);
    expect(calls.filter((c) => c === 'select')).toHaveLength(2);
  });

  it('bulkUpdateStatus plans from → to per block type and writes nothing on a dry run', async () => {
    const { ctx, calls } = ctxWith([
      [
        { id: ULID_A, type: 'pbi', props: { number: 1, title: 'P', status: 'backlog' } },
        { id: ULID_B, type: 'sbi', props: { number: 2, title: 'S', status: 'todo' } },
      ],
    ]);
    const out = await bulkUpdateStatus(ctx, {
      items: [
        { blockId: ULID_A, status: 'done' },
        { blockId: ULID_B, status: 'archived' },
      ],
      dryRun: true,
    });
    expect(out).toEqual({
      dryRun: true,
      wouldUpdate: 2,
      items: [
        { id: ULID_A, key: 'PBI-1', title: 'P', from: 'backlog', to: 'done' },
        { id: ULID_B, key: 'SBI-2', title: 'S', from: 'todo', to: 'archived' },
      ],
    });
    expect(calls).not.toContain('update');
  });

  it('bulkUpdateStatus rejects a status that is wrong for the block type, before any write', async () => {
    const rows = [{ id: ULID_A, type: 'pbi', props: { number: 1, title: 'P', status: 'backlog' } }];
    const { ctx, calls } = ctxWith([rows]);
    await expect(
      bulkUpdateStatus(ctx, { items: [{ blockId: ULID_A, status: 'archived' }], dryRun: false }),
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(calls).not.toContain('transaction');
  });

  it('bulkUpdateStatus rejects duplicates, unknown blocks and non-PBI/SBI blocks', async () => {
    await expect(
      bulkUpdateStatus(ctxWith().ctx, {
        items: [
          { blockId: ULID_A, status: 'done' },
          { blockId: ULID_A, status: 'ready' },
        ],
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(
      bulkUpdateStatus(ctxWith([[]]).ctx, { items: [{ blockId: ULID_A, status: 'done' }], dryRun: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      bulkUpdateStatus(ctxWith([[{ id: ULID_A, type: 'page', props: {} }]]).ctx, {
        items: [{ blockId: ULID_A, status: 'done' }],
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('bulkUpdateStatus commits inside one transaction', async () => {
    const pbi = { id: ULID_A, type: 'pbi', props: { number: 1, title: 'P', status: 'backlog' } };
    const { ctx, calls } = ctxWith([
      [pbi],
      // updatePbiStatus: existing row, then the updated row.
      [{ workspaceId: 'ws_1', props: pbi.props }],
      [{ id: ULID_A, props: { ...pbi.props, status: 'done' }, updatedAt: new Date() }],
    ]);
    const out = await bulkUpdateStatus(ctx, {
      items: [{ blockId: ULID_A, status: 'done' }],
      dryRun: false,
    });
    expect(out).toMatchObject({ dryRun: false, updated: 1 });
    expect(calls).toContain('transaction');
    expect(calls).toContain('update');
  });
});

describe('image tools: local path guard', () => {
  it('refuses `path` unless the context explicitly allows local files', async () => {
    await expect(uploadImage(ctxWith().ctx, { path: '/etc/hostname' })).rejects.toMatchObject({
      code: 'INVALID',
    });
    await expect(
      uploadImage(ctxWith([], { allowLocalPath: false }).ctx, { path: '/etc/hostname' }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('still reads a local file for a stdio context', async () => {
    const { ctx } = ctxWith([], { allowLocalPath: true });
    await expect(uploadImage(ctx, { path: '/definitely/not/here.png' })).rejects.toThrow(
      /cannot read path/,
    );
  });
});

describe('whoami', () => {
  it('reports workspace, actor and token details without the token itself', async () => {
    const expiresAt = new Date(Date.now() + 10 * 86_400_000 + 60_000);
    const { ctx } = ctxWith(
      [[{ id: 'ws_1', slug: 'acme', name: 'Acme' }], [{ id: 'user_1', name: 'Kei' }]],
      {
        session: {
          tokenId: 'tok_1',
          tokenLabel: 'muse',
          tokenSuffix: 'abcd2345',
          scopes: ['read'],
          expiresAt,
          transport: 'http',
          profile: ['pm'],
          confirmDestructive: true,
        },
      },
    );
    const out = await whoami(ctx, {});
    expect(out).toEqual({
      workspace: { id: 'ws_1', slug: 'acme', name: 'Acme' },
      user: { id: 'user_1', name: 'Kei' },
      token: {
        label: 'muse',
        suffix: 'abcd2345',
        scopes: ['read'],
        expiresAt: expiresAt.toISOString(),
        expiresInDays: 10,
      },
      transport: 'http',
      profile: ['pm'],
      confirmDestructive: true,
    });
  });
});

describe('getDoc', () => {
  const body = {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }],
  };

  it('requires a target and caps maxChars', () => {
    expect(() => getDocSchema.parse({})).toThrow();
    expect(getDocSchema.parse({ pageId: 'p' }).maxChars).toBe(60_000);
    expect(() => getDocSchema.parse({ blockId: 'b', maxChars: 200_001 })).toThrow();
  });

  it('returns the body as markdown with the block reference', async () => {
    const updatedAt = new Date();
    const { ctx } = ctxWith([
      [{ id: ULID_A, type: 'pbi', workspaceId: 'ws_1', props: { number: 4, title: 'T', status: 'ready', doc: body }, updatedAt }],
    ]);
    expect(await getDoc(ctx, { blockId: ULID_A, maxChars: 60_000 })).toEqual({
      id: ULID_A,
      type: 'pbi',
      key: 'PBI-4',
      title: 'T',
      status: 'ready',
      markdown: 'hello world\n',
      chars: 12,
      truncated: false,
      updatedAt,
    });
  });

  it('truncates on request, returns an empty body for a block without one', async () => {
    const row = { id: ULID_A, type: 'page', workspaceId: 'ws_1', props: { title: 'P', doc: body }, updatedAt: new Date() };
    const cut = (await getDoc(ctxWith([[row]]).ctx, { blockId: ULID_A, maxChars: 5 })) as {
      markdown: string;
      truncated: boolean;
    };
    expect(cut).toMatchObject({ markdown: 'hello', truncated: true, chars: 12 });
    const empty = await getDoc(
      ctxWith([[{ ...row, props: { title: 'P' } }]]).ctx,
      { pageId: ULID_A, maxChars: 60_000 },
    );
    expect(empty).toMatchObject({ markdown: '', truncated: false });
  });

  it('never reads across workspaces', async () => {
    const foreign = { id: ULID_A, type: 'page', workspaceId: 'ws_other', props: { doc: body }, updatedAt: new Date() };
    await expect(
      getDoc(ctxWith([[foreign]]).ctx, { blockId: ULID_A, maxChars: 60_000 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      getDoc(ctxWith([[]]).ctx, { blockId: ULID_A, maxChars: 60_000 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
