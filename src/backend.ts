import type { Backend, BackendFactory, Creds } from "./types.js";
import { createMailService, verifyImap } from "./mail.js";
import { createCalendarService } from "./calendar.js";
import { createRemindersService } from "./reminders.js";
import { createContactsService } from "./contacts.js";
import { createMemoryPhoneIndex } from "./phoneIndex.js";

/** One phone index per address book for the life of the process (stdio and serve keep running between calls). */
const phoneIndex = createMemoryPhoneIndex();

/** Builds the per-request Backend. Every service opens its own short-lived connection: the server keeps no session. */
export const createBackend: BackendFactory = (creds: Creds): Backend => {
  const calendar = createCalendarService(creds);
  return {
    mail: createMailService(creds),
    calendar,
    contacts: createContactsService(creds, { phoneIndex }),
    reminders: createRemindersService(creds),
    /** Checks the credentials with an IMAP login. Apple IDs that are not iCloud mail addresses have no mailbox,
     *  so IMAP refuses them even with a valid app-specific password: fall back to a CalDAV login so calendar,
     *  contacts and reminders still work. Mail tools then report the IMAP error. */
    async verify() {
      try {
        await verifyImap(creds);
      } catch (imapErr) {
        try {
          await calendar.listCalendars();
        } catch {
          throw imapErr;
        }
      }
    },
  };
};
