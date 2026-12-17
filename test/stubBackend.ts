import { type Backend, type BackendFactory, UserError } from '../src/types.js';

/** Recognisable fake credentials: tests check that they never appear in tokens or logs. */
export const FAKE_ID = 'fake-owner@example.com';
export const FAKE_PASSWORD = 'zzzz-yyyy-xxxx-wwww';

/** Accepts any credential pair. */
export const stubBackendFactory: BackendFactory = () => ({
  async verify() {},
  mail: {
    listFolders: async () => [{ path: 'INBOX', name: 'INBOX' }],
    search: async () => [], read: async () => { throw new UserError('none'); },
    setSeen: async () => {}, move: async () => ({ folder: 'x' }), createDraft: async () => ({ folder: 'Drafts' }),
    send: async () => ({ messageId: '<x@example.com>', accepted: [] }),
  },
  calendar: {
    listCalendars: async () => [], listEvents: async () => [],
    createEvent: async () => { throw new UserError('stub'); }, updateEvent: async () => { throw new UserError('stub'); }, deleteEvent: async () => {},
  },
  contacts: { search: async () => [], get: async () => { throw new UserError('stub'); }, create: async () => { throw new UserError('stub'); }, update: async () => { throw new UserError('stub'); } },
  reminders: { listLists: async () => ({ lists: [], unavailableReason: 'stub' }), list: async () => [] },
} satisfies Backend);
