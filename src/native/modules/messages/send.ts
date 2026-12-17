// AppleScript used to send a message. All user data (recipient, text, attachment path) goes through argv;
// the script source is a constant and never contains user input.
import { runAppleScript } from "../../lib/osascript.js";

export const SEND_SCRIPT = `on run argv
  set targetKind to item 1 of argv
  set targetId to item 2 of argv
  set bodyText to item 3 of argv
  set attachmentPath to item 4 of argv
  set preferredService to item 5 of argv
  set allowSms to item 6 of argv
  tell application "Messages"
    if targetKind is "chat" then
      set theChat to chat id targetId
      if bodyText is not "" then send bodyText to theChat
      if attachmentPath is not "" then send (POSIX file attachmentPath) to theChat
      return "sent to chat"
    end if
    if preferredService is not "SMS" then
      try
        set theAccount to 1st account whose service type = iMessage
        set theBuddy to participant targetId of theAccount
        if bodyText is not "" then send bodyText to theBuddy
        if attachmentPath is not "" then send (POSIX file attachmentPath) to theBuddy
        return "sent via iMessage"
      on error errMsg number errNum
        if allowSms is not "1" then error errMsg number errNum
      end try
    end if
    set theAccount to 1st account whose service type = SMS
    set theBuddy to participant targetId of theAccount
    if bodyText is not "" then send bodyText to theBuddy
    if attachmentPath is not "" then send (POSIX file attachmentPath) to theBuddy
    return "sent via SMS"
  end tell
end run
`;

export interface SendScriptInput { address?: string; chatGuid?: string; text: string; attachmentPath?: string; service?: "iMessage" | "SMS"; smsFallback: boolean }

export function buildSendArgs(i: SendScriptInput): string[] {
  const isChat = !!i.chatGuid;
  return [isChat ? "chat" : "buddy", (isChat ? i.chatGuid : i.address) ?? "", i.text, i.attachmentPath ?? "", i.service ?? "iMessage", i.smsFallback ? "1" : "0"];
}

export function sendViaAppleScript(i: SendScriptInput): Promise<unknown> {
  return runAppleScript(SEND_SCRIPT, buildSendArgs(i), { timeoutMs: 60_000 });
}
