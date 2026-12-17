// Registry of all app modules. Add new modules here.
import type { AppModule } from "./types.js";
import { module as messages } from "./messages/index.js";
import { module as notes } from "./notes/index.js";
import { module as reminders } from "./reminders/index.js";
import { module as calendar } from "./calendar/index.js";
import { module as contacts } from "./contacts/index.js";
import { module as photos } from "./photos/index.js";
import { module as music } from "./music/index.js";
import { module as mail } from "./mail/index.js";

import { module as files } from "./files/index.js";
import { module as safari } from "./safari/index.js";
import { module as voicememos } from "./voicememos/index.js";
import { module as shortcuts } from "./shortcuts/index.js";
import { module as books } from "./books/index.js";
import { module as podcasts } from "./podcasts/index.js";
import { module as iwork } from "./iwork/index.js";
import { module as maps } from "./maps/index.js";

export const ALL_MODULES: AppModule[] = [messages, notes, reminders, calendar, contacts, photos, music, mail, files, safari, voicememos, shortcuts, books, podcasts, iwork, maps];
