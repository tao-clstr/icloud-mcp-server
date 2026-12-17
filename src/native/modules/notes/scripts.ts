// AppleScript sources for the Notes write operations. All user data (title, HTML body, folder, account, note id) arrives
// through `argv`; nothing is interpolated into the source. Scripts print one JSON object so the TS side never splits on
// separators. Written with String.raw: backslashes below are AppleScript escapes.

export const SCRIPT_TIMEOUT_SECONDS = 60;

const HELPERS = String.raw`
on replaceText(t, a, b)
  set savedDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to a
  set parts to text items of t
  set AppleScript's text item delimiters to b
  set r to parts as text
  set AppleScript's text item delimiters to savedDelims
  return r
end replaceText

on jsonString(t)
  set t to my replaceText(t, "\\", "\\\\")
  set t to my replaceText(t, "\"", "\\\"")
  set t to my replaceText(t, return, "\\n")
  set t to my replaceText(t, linefeed, "\\n")
  set t to my replaceText(t, tab, "\\t")
  return "\"" & t & "\""
end jsonString

on escapeHtml(t)
  set t to my replaceText(t, "&", "&amp;")
  set t to my replaceText(t, "<", "&lt;")
  set t to my replaceText(t, ">", "&gt;")
  return t
end escapeHtml

on resultJson(theId, theName)
  return "{\"id\":" & my jsonString(theId) & ",\"name\":" & my jsonString(theName) & "}"
end resultJson
`;

const FOLDER_LOOKUP = String.raw`
      if folderName is "" then
        set theFolder to default folder of theAccount
      else if accountName is "" then
        set theFolder to folder folderName
      else
        set theFolder to folder folderName of theAccount
      end if
`;

const ACCOUNT_LOOKUP = String.raw`
      if accountName is "" then
        set theAccount to default account
      else
        set theAccount to account accountName
      end if
`;

/** argv: 1 full HTML body (title heading + content), 2 folder name or "", 3 account name or "". */
export const CREATE_SCRIPT = String.raw`
on run argv
  set bodyHtml to item 1 of argv
  set folderName to item 2 of argv
  set accountName to item 3 of argv
  with timeout of ${SCRIPT_TIMEOUT_SECONDS} seconds
    tell application "Notes"
${ACCOUNT_LOOKUP}${FOLDER_LOOKUP}
      set theNote to make new note at theFolder with properties {body:bodyHtml}
      set theId to id of theNote
      set theName to name of theNote
    end tell
  end timeout
  return my resultJson(theId, theName)
end run
${HELPERS}`;

/** argv: 1 note id (x-coredata://...), 2 escaped title HTML or "" to keep the current title, 3 body HTML. */
export const UPDATE_SCRIPT = String.raw`
on run argv
  set noteId to item 1 of argv
  set titleHtml to item 2 of argv
  set bodyHtml to item 3 of argv
  with timeout of ${SCRIPT_TIMEOUT_SECONDS} seconds
    tell application "Notes"
      set theNote to note id noteId
      if titleHtml is "" then set titleHtml to my escapeHtml(name of theNote)
      set body of theNote to "<div><h1>" & titleHtml & "</h1></div>" & bodyHtml
      set theId to id of theNote
      set theName to name of theNote
    end tell
  end timeout
  return my resultJson(theId, theName)
end run
${HELPERS}`;

/** argv: 1 note id, 2 HTML fragment to add at the end. */
export const APPEND_SCRIPT = String.raw`
on run argv
  set noteId to item 1 of argv
  set fragmentHtml to item 2 of argv
  with timeout of ${SCRIPT_TIMEOUT_SECONDS} seconds
    tell application "Notes"
      set theNote to note id noteId
      set body of theNote to (body of theNote) & fragmentHtml
      set theId to id of theNote
      set theName to name of theNote
    end tell
  end timeout
  return my resultJson(theId, theName)
end run
${HELPERS}`;

/** argv: 1 note id, 2 destination folder name, 3 account name or "". */
export const MOVE_SCRIPT = String.raw`
on run argv
  set noteId to item 1 of argv
  set folderName to item 2 of argv
  set accountName to item 3 of argv
  with timeout of ${SCRIPT_TIMEOUT_SECONDS} seconds
    tell application "Notes"
      set theNote to note id noteId
${ACCOUNT_LOOKUP}${FOLDER_LOOKUP}
      move theNote to theFolder
      set theId to id of theNote
      set theName to name of theNote
    end tell
  end timeout
  return my resultJson(theId, theName)
end run
${HELPERS}`;
