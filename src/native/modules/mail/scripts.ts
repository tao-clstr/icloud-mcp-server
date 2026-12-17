// AppleScript sources for the write paths. They are CONSTANTS: every user value (subject, body, addresses,
// message ids, mailbox names) travels in `argv`, never in the source text.
//
// argv layouts (all items are strings):
//   set-seen : acctId, messageId, "true"|"false", nSegs, ...segs
//   move     : srcAcctId, messageId, nSrc, destAcctId, nDest, ...srcSegs, ...destSegs
//   compose  : acctId ("" = Mail's default account), subject, body, nTo, nCc, nBcc, ...to, ...cc, ...bcc
// acctId is the account UUID Mail uses (`id of account`); "" means a mailbox that lives under "On My Mac".
// The script is identified by the message's Message-ID header, because the database row id is not visible to scripts.

const HANDLERS = `
on resolveMailbox(acctId, segs)
	tell application "Mail"
		if acctId is "" then
			set mb to mailbox (item 1 of segs)
		else
			set mb to mailbox (item 1 of segs) of (first account whose id is acctId)
		end if
		repeat with i from 2 to (count of segs)
			set mb to mailbox (item i of segs) of mb
		end repeat
		return mb
	end tell
end resolveMailbox

on findMessage(mb, mid)
	set bare to mid
	if bare starts with "<" and bare ends with ">" then set bare to text 2 thru -2 of bare
	tell application "Mail"
		repeat with candidate in {bare, "<" & bare & ">"}
			set found to (messages of mb whose message id is (candidate as text))
			if (count of found) > 0 then return item 1 of found
		end repeat
	end tell
	error "Message not found in Mail" number -1728
end findMessage
`;

export const SET_SEEN_SCRIPT = `${HANDLERS}
on run argv
	set acctId to item 1 of argv
	set mid to item 2 of argv
	set flagText to item 3 of argv
	set n to (item 4 of argv) as integer
	set segs to items 5 thru (4 + n) of argv
	with timeout of 60 seconds
		set mb to my resolveMailbox(acctId, segs)
		set theMessage to my findMessage(mb, mid)
		tell application "Mail" to set read status of theMessage to (flagText is "true")
	end timeout
	return "ok"
end run
`;

export const MOVE_SCRIPT = `${HANDLERS}
on run argv
	set srcAcct to item 1 of argv
	set mid to item 2 of argv
	set nSrc to (item 3 of argv) as integer
	set destAcct to item 4 of argv
	set nDest to (item 5 of argv) as integer
	set srcSegs to items 6 thru (5 + nSrc) of argv
	set destSegs to items (6 + nSrc) thru (5 + nSrc + nDest) of argv
	with timeout of 60 seconds
		set srcMb to my resolveMailbox(srcAcct, srcSegs)
		set destMb to my resolveMailbox(destAcct, destSegs)
		set theMessage to my findMessage(srcMb, mid)
		tell application "Mail" to move theMessage to destMb
	end timeout
	return "ok"
end run
`;

function compose(finalCommand: "save msg" | "send msg"): string {
  return `
on run argv
	set acctId to item 1 of argv
	set theSubject to item 2 of argv
	set theBody to item 3 of argv
	set nTo to (item 4 of argv) as integer
	set nCc to (item 5 of argv) as integer
	set nBcc to (item 6 of argv) as integer
	set addrs to {}
	if (count of argv) > 6 then set addrs to items 7 thru -1 of argv
	with timeout of 60 seconds
		tell application "Mail"
			set msg to make new outgoing message with properties {subject:theSubject, content:theBody, visible:false}
			repeat with i from 1 to nTo
				tell msg to make new to recipient at end of to recipients with properties {address:(item i of addrs)}
			end repeat
			repeat with i from 1 to nCc
				tell msg to make new cc recipient at end of cc recipients with properties {address:(item (nTo + i) of addrs)}
			end repeat
			repeat with i from 1 to nBcc
				tell msg to make new bcc recipient at end of bcc recipients with properties {address:(item (nTo + nCc + i) of addrs)}
			end repeat
			if acctId is not "" then
				set acct to first account whose id is acctId
				set theAddress to item 1 of (email addresses of acct)
				set theName to full name of acct
				if theName is "" then
					set sender of msg to theAddress
				else
					set sender of msg to (theName & " <" & theAddress & ">")
				end if
			end if
			${finalCommand}
		end tell
	end timeout
	return "ok"
end run
`;
}

export const DRAFT_SCRIPT = compose("save msg");
export const SEND_SCRIPT = compose("send msg");

/** Builds the compose argv. Counts are strings; recipients are flattened in to, cc, bcc order. */
export function composeArgs(acctId: string, subject: string, body: string, to: string[], cc: string[], bcc: string[]): string[] {
  return [acctId, subject, body, String(to.length), String(cc.length), String(bcc.length), ...to, ...cc, ...bcc];
}

export function setSeenArgs(acctId: string, messageId: string, seen: boolean, segs: string[]): string[] {
  return [acctId, messageId, seen ? "true" : "false", String(segs.length), ...segs];
}

export function moveArgs(srcAcct: string, messageId: string, srcSegs: string[], destAcct: string, destSegs: string[]): string[] {
  return [srcAcct, messageId, String(srcSegs.length), destAcct, String(destSegs.length), ...srcSegs, ...destSegs];
}
