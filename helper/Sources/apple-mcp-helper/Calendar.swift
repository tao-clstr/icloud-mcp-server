// Calendar handlers: commands "calendar.*". Two stores sit behind the `CalStore` protocol:
//  - CalEKStore: the real EventKit implementation;
//  - CalFakeStore: an in-memory store with synthetic data, selected with APPLE_MCP_HELPER_FAKE=1 (tests, CI, demos).
//    APPLE_MCP_HELPER_FAKE_STATE=<file> persists the fake state between invocations (each helper call is a new process).
//    APPLE_MCP_HELPER_FAKE_AUTH=granted|denied|not_determined|restricted|write_only simulates the authorization status.
// Safety: only `calendar.requestAccess` may ever trigger the macOS permission prompt. `calendar.authStatus` is passive.
// All other commands refuse to run unless the authorization status is already "granted".
// Output: ISO 8601 with UTC offset in the event time zone, plus `timezone`. Logs go to stderr, never stdout.
import Foundation
import EventKit
import CoreGraphics

// MARK: - Output types (field names follow the CalDAV-style shapes: id, calendarId, uid, name, readOnly, components, description...)

struct CalInfoOut: Encodable {
    let id: String
    let name: String
    let color: String?
    let components: [String]
    let readOnly: Bool
    let account: String?
    let accountType: String?
    let type: String
    let subscribed: Bool
}

struct CalAttendeeOut: Codable {
    let name: String?
    let email: String?
    let status: String
    let isOrganizer: Bool
}

struct CalRuleData: Codable {
    var frequency: String // daily|weekly|monthly|yearly
    var interval: Int
    var daysOfWeek: [String]? // mon...sun
    var count: Int?
    var until: Date?
}

struct CalRuleOut: Encodable {
    let frequency: String
    let interval: Int
    let daysOfWeek: [String]?
    let count: Int?
    let until: String?
}

struct CalAlarmOut: Encodable { let minutesBefore: Int }

struct CalEventOut: Encodable {
    let id: String
    let calendarId: String
    let calendarName: String
    let uid: String
    let title: String
    let start: String
    let end: String
    let allDay: Bool
    let timezone: String
    let location: String?
    let description: String?
    let url: String?
    let recurrence: CalRuleOut?
    let attendees: [CalAttendeeOut]?
    let alarms: [CalAlarmOut]
    let isRecurring: Bool
    let isDetached: Bool
    let occurrenceDate: String?
    let availability: String?
    let status: String?
    let etag: String?
}

/// Internal event representation shared by both stores.
struct CalEventData {
    var id: String
    var uid: String
    var calendarId: String
    var calendarName: String
    var title: String
    var start: Date
    var end: Date // exclusive for all-day events
    var allDay: Bool
    var tz: TimeZone
    var location: String?
    var notes: String?
    var url: String?
    var recurrence: CalRuleData?
    var alarms: [Int]
    var attendees: [CalAttendeeOut]
    var isRecurring: Bool
    var isDetached: Bool
    var occurrence: Date?
    var availability: String?
    var status: String?
    var lastModified: Date?
}

func calIso(_ d: Date, _ tz: TimeZone) -> String {
    let f = ISO8601DateFormatter()
    f.timeZone = tz
    f.formatOptions = [.withInternetDateTime]
    return f.string(from: d)
}

func calRender(_ e: CalEventData) -> CalEventOut {
    var rule: CalRuleOut? = nil
    if let r = e.recurrence {
        rule = CalRuleOut(frequency: r.frequency, interval: r.interval, daysOfWeek: r.daysOfWeek, count: r.count, until: r.until.map { calIso($0, e.tz) })
    }
    return CalEventOut(
        id: e.id, calendarId: e.calendarId, calendarName: e.calendarName, uid: e.uid, title: e.title,
        start: calIso(e.start, e.tz), end: calIso(e.end, e.tz), allDay: e.allDay, timezone: e.tz.identifier == "GMT" ? "UTC" : e.tz.identifier,
        location: e.location, description: e.notes, url: e.url, recurrence: rule,
        attendees: e.attendees.isEmpty ? nil : e.attendees, alarms: e.alarms.map { CalAlarmOut(minutesBefore: $0) },
        isRecurring: e.isRecurring, isDetached: e.isDetached,
        occurrenceDate: e.isRecurring ? e.occurrence.map { calIso($0, e.tz) } : nil,
        availability: e.availability, status: e.status, etag: e.lastModified.map { iso8601($0) })
}

// MARK: - Payload helpers (JSONSerialization so that "absent" and "null" can be told apart)

struct CalPayload {
    let d: [String: Any]
    init(_ data: Data) throws {
        if data.isEmpty { d = [:]; return }
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HelperError.invalid("Payload must be a JSON object")
        }
        d = o
    }
    func has(_ k: String) -> Bool { d[k] != nil }
    func isNull(_ k: String) -> Bool { d[k] is NSNull }
    func string(_ k: String) -> String? { d[k] as? String }
    func int(_ k: String) -> Int? { (d[k] as? NSNumber)?.intValue }
    func bool(_ k: String) -> Bool? { d[k] as? Bool }
    func strings(_ k: String) -> [String]? { d[k] as? [String] }
    func ints(_ k: String) -> [Int]? { (d[k] as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } }
    func object(_ k: String) -> [String: Any]? { d[k] as? [String: Any] }
}

enum CalSpan: String { case this_event, future_events }

enum CalChange<T> { case keep, set(T), clear }

struct CalInput {
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var tz: TimeZone
    var location: String?
    var notes: String?
    var url: String?
    var alarms: [Int]
    var calendarId: String?
    var recurrence: CalRuleData?
}

struct CalPatch {
    var title: String?
    var start: Date?
    var end: Date?
    var allDay: Bool?
    var tz: TimeZone?
    var location: CalChange<String> = .keep
    var notes: CalChange<String> = .keep
    var url: CalChange<String> = .keep
    var alarms: [Int]?
    var calendarId: String?
    var recurrence: CalChange<CalRuleData> = .keep
    var touchesTime: Bool { start != nil || end != nil || allDay != nil || tz != nil }
}

// MARK: - Dates

func calZone(_ id: String?) throws -> TimeZone {
    guard let id = id, !id.isEmpty else { return TimeZone.current }
    guard let tz = TimeZone(identifier: id) else { throw HelperError.invalid("Unknown time zone: \(id)") }
    return tz
}

func calGregorian(_ tz: TimeZone) -> Calendar {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = tz
    return c
}

/// Parse a date (YYYY-MM-DD, interpreted in `tz`), a date-time with offset, or a floating date-time (interpreted in `tz`).
func calParse(_ s: String, _ tz: TimeZone) throws -> (date: Date, dateOnly: Bool) {
    let t = s.trimmingCharacters(in: .whitespaces)
    if t.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil {
        let f = ISO8601DateFormatter()
        f.timeZone = tz
        f.formatOptions = [.withFullDate]
        guard let d = f.date(from: t) else { throw HelperError.invalid("Invalid date: \(s)") }
        return (d, true)
    }
    if t.range(of: #"(Z|[+-]\d{2}:?\d{2})$"#, options: .regularExpression) != nil {
        guard let d = parseISO8601(t) else { throw HelperError.invalid("Invalid ISO 8601 date-time: \(s)") }
        return (d, false)
    }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = tz
    for fmt in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm"] {
        f.dateFormat = fmt
        if let d = f.date(from: t) { return (d, false) }
    }
    throw HelperError.invalid("Invalid ISO 8601 date: \(s)")
}

/// All-day events: start is local midnight; end is exclusive and always after start (one day by default).
func calNormalizeAllDay(_ start: Date, _ end: Date, _ tz: TimeZone) -> (Date, Date) {
    let cal = calGregorian(tz)
    let s = cal.startOfDay(for: start)
    var e = end
    if e <= s { return (s, cal.date(byAdding: .day, value: 1, to: s) ?? s.addingTimeInterval(86400)) }
    if e != cal.startOfDay(for: e) { e = cal.date(byAdding: .day, value: 1, to: cal.startOfDay(for: e)) ?? e }
    return (s, e)
}

let calWeekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] // index + 1 = Gregorian weekday

func calParseRule(_ o: [String: Any], _ tz: TimeZone) throws -> CalRuleData {
    guard let f = o["frequency"] as? String, ["daily", "weekly", "monthly", "yearly"].contains(f) else {
        throw HelperError.invalid("recurrence.frequency must be daily, weekly, monthly or yearly")
    }
    let interval = (o["interval"] as? NSNumber)?.intValue ?? 1
    guard interval >= 1 && interval <= 999 else { throw HelperError.invalid("recurrence.interval must be between 1 and 999") }
    var days: [String]? = nil
    if let ds = o["daysOfWeek"] as? [String] {
        for d in ds where !calWeekdayNames.contains(d) { throw HelperError.invalid("recurrence.daysOfWeek entries must be mon, tue, wed, thu, fri, sat or sun") }
        if f != "weekly" { throw HelperError.invalid("recurrence.daysOfWeek is only supported with frequency weekly") }
        days = ds.isEmpty ? nil : ds
    }
    let count = (o["count"] as? NSNumber)?.intValue
    var until: Date? = nil
    if let u = o["until"] as? String { until = try calParse(u, tz).date }
    if count != nil && until != nil { throw HelperError.invalid("recurrence: give either count or until, not both") }
    if let c = count, c < 1 { throw HelperError.invalid("recurrence.count must be at least 1") }
    return CalRuleData(frequency: f, interval: interval, daysOfWeek: days, count: count, until: until)
}

func calBuildInput(_ p: CalPayload) throws -> CalInput {
    guard let title = p.string("title"), !title.trimmingCharacters(in: .whitespaces).isEmpty else { throw HelperError.invalid("title is required") }
    let tz = try calZone(p.string("timezone"))
    guard let s = p.string("start") else { throw HelperError.invalid("start is required") }
    let (start0, dateOnly) = try calParse(s, tz)
    let allDay = p.bool("allDay") ?? dateOnly
    var end0: Date
    if let e = p.string("end") { end0 = try calParse(e, tz).date } else { end0 = allDay ? start0.addingTimeInterval(86400) : start0.addingTimeInterval(3600) }
    var start = start0
    if allDay { (start, end0) = calNormalizeAllDay(start0, end0, tz) }
    else if end0 <= start { throw HelperError.invalid("end must be after start") }
    var rule: CalRuleData? = nil
    if let r = p.object("recurrence") { rule = try calParseRule(r, tz) }
    let alarms = p.ints("alarms") ?? []
    for a in alarms where a < 0 || a > 40320 { throw HelperError.invalid("alarms are minutes before the start, between 0 and 40320") }
    if alarms.count > 5 { throw HelperError.invalid("At most 5 alarms") }
    return CalInput(title: title, start: start, end: end0, allDay: allDay, tz: tz, location: p.string("location"), notes: p.string("description"),
                    url: p.string("url"), alarms: alarms, calendarId: p.string("calendarId"), recurrence: rule)
}

func calBuildPatch(_ p: CalPayload, existing ex: CalEventData) throws -> CalPatch {
    var patch = CalPatch()
    if let t = p.string("title") {
        if t.trimmingCharacters(in: .whitespaces).isEmpty { throw HelperError.invalid("title cannot be empty") }
        patch.title = t
    }
    func change(_ k: String) -> CalChange<String> { p.isNull(k) ? .clear : (p.string(k).map { .set($0) } ?? .keep) }
    patch.location = change("location")
    patch.notes = change("description")
    patch.url = change("url")
    patch.calendarId = p.string("calendarId")
    if let a = p.ints("alarms") {
        for m in a where m < 0 || m > 40320 { throw HelperError.invalid("alarms are minutes before the start, between 0 and 40320") }
        if a.count > 5 { throw HelperError.invalid("At most 5 alarms") }
        patch.alarms = a
    }
    let tz = p.has("timezone") ? try calZone(p.string("timezone")) : ex.tz
    let newAllDay = p.bool("allDay") ?? ex.allDay
    let touches = p.has("start") || p.has("end") || p.has("allDay") || p.has("timezone")
    if touches {
        var start = ex.start
        var startGiven = false
        if let s = p.string("start") { start = try calParse(s, tz).date; startGiven = true }
        var end: Date
        if let e = p.string("end") { end = try calParse(e, tz).date }
        else if startGiven || newAllDay != ex.allDay { end = start.addingTimeInterval(ex.end.timeIntervalSince(ex.start)) }
        else { end = ex.end }
        if newAllDay { (start, end) = calNormalizeAllDay(start, end, tz) }
        else if end <= start { throw HelperError.invalid("end must be after start") }
        patch.start = start
        patch.end = end
        patch.allDay = newAllDay
        patch.tz = tz
    }
    if p.isNull("recurrence") { patch.recurrence = .clear }
    else if let r = p.object("recurrence") { patch.recurrence = .set(try calParseRule(r, tz)) }
    return patch
}

// MARK: - Store protocol

protocol CalStore {
    var backendName: String { get }
    func authStatus() -> String
    func requestAccess() async throws -> String
    func calendars() throws -> [CalInfoOut]
    func occurrences(from: Date, to: Date, calendarIds: [String]?) throws -> [CalEventData]
    func find(id: String, occurrence: Date?) throws -> CalEventData?
    func create(_ input: CalInput) throws -> CalEventData
    func update(id: String, occurrence: Date?, patch: CalPatch, span: CalSpan) throws -> CalEventData
    func delete(id: String, occurrence: Date?, span: CalSpan) throws
    /// A store instance that reads the persisted state again (used to verify writes honestly).
    func fresh() -> CalStore
}

func calReadOnlyError(_ name: String, _ accountType: String?) -> HelperError {
    .invalid("read_only_calendar: calendar \"\(name)\"\(accountType.map { " (\($0))" } ?? "") is read-only (shared, subscribed or immutable). Choose a calendar where calendar_list_calendars shows readOnly=false.")
}

// MARK: - Real EventKit store

final class CalEKStore: CalStore {
    let store = EKEventStore()
    var backendName: String { "eventkit" }

    func authStatus() -> String {
        switch EKEventStore.authorizationStatus(for: .event).rawValue {
        case 0: return "not_determined"
        case 1: return "restricted"
        case 2: return "denied"
        case 3: return "granted"
        case 4: return "write_only"
        default: return "unknown"
        }
    }

    func requestAccess() async throws -> String {
        let st = store
        let granted: Bool = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Bool, Error>) in
            let done: @Sendable (Bool, Error?) -> Void = { ok, err in
                if let err = err { cont.resume(throwing: err) } else { cont.resume(returning: ok) }
            }
            if #available(macOS 14.0, *) { st.requestFullAccessToEvents(completion: done) } else { st.requestAccess(to: .event, completion: done) }
        }
        return granted ? "granted" : authStatus()
    }

    func fresh() -> CalStore { CalEKStore() }

    private func hex(_ c: CGColor?) -> String? {
        guard let c = c, let srgb = c.converted(to: CGColorSpace(name: CGColorSpace.sRGB)!, intent: .defaultIntent, options: nil),
              let comps = srgb.components, comps.count >= 3 else { return nil }
        func b(_ v: CGFloat) -> Int { max(0, min(255, Int((v * 255).rounded()))) }
        return String(format: "#%02X%02X%02X", b(comps[0]), b(comps[1]), b(comps[2]))
    }

    private func typeName(_ c: EKCalendar) -> String {
        switch c.type.rawValue {
        case 0: return "local"
        case 1: return "caldav"
        case 2: return "exchange"
        case 3: return "subscription"
        case 4: return "birthday"
        default: return "unknown"
        }
    }

    private func isReadOnly(_ c: EKCalendar) -> Bool { !c.allowsContentModifications || c.isImmutable }

    func calendars() throws -> [CalInfoOut] {
        store.calendars(for: .event).map { c in
            CalInfoOut(id: c.calendarIdentifier, name: c.title, color: hex(c.cgColor), components: ["VEVENT"], readOnly: isReadOnly(c),
                       account: c.source?.title, accountType: typeName(c), type: typeName(c), subscribed: c.type == .subscription || c.isSubscribed)
        }
    }

    private func resolveCalendar(_ idOrName: String) throws -> EKCalendar {
        let all = store.calendars(for: .event)
        if let c = all.first(where: { $0.calendarIdentifier == idOrName }) { return c }
        let byName = all.filter { $0.title.lowercased() == idOrName.lowercased() }
        if byName.count == 1 { return byName[0] }
        if byName.count > 1 { throw HelperError.invalid("Several calendars are named \"\(idOrName)\"; use the calendar id from calendar_list_calendars") }
        throw HelperError.notFound("Calendar not found: \(idOrName)")
    }

    private func conv(_ e: EKEvent) -> CalEventData {
        let tz = (e.isAllDay ? nil : e.timeZone) ?? TimeZone.current
        var start = e.startDate ?? Date()
        var end = e.endDate ?? start
        if e.isAllDay { (start, end) = calNormalizeAllDay(start, end, tz) }
        var rule: CalRuleData? = nil
        if let r = e.recurrenceRules?.first {
            let freq = ["daily", "weekly", "monthly", "yearly"][max(0, min(3, r.frequency.rawValue))]
            let days = r.daysOfTheWeek?.map { calWeekdayNames[max(0, min(6, $0.dayOfTheWeek.rawValue - 1))] }
            rule = CalRuleData(frequency: freq, interval: r.interval, daysOfWeek: days, count: (r.recurrenceEnd?.occurrenceCount).flatMap { $0 > 0 ? $0 : nil }, until: r.recurrenceEnd?.endDate)
        }
        var alarms: [Int] = []
        for a in e.alarms ?? [] where a.absoluteDate == nil { alarms.append(max(0, Int((-a.relativeOffset / 60).rounded()))) }
        var attendees: [CalAttendeeOut] = []
        let statusNames = ["unknown", "pending", "accepted", "declined", "tentative", "delegated", "completed", "in_process"]
        for p in e.attendees ?? [] {
            let email = p.url.scheme == "mailto" ? String(p.url.absoluteString.dropFirst(7)) : nil
            attendees.append(CalAttendeeOut(name: p.name, email: email, status: statusNames[max(0, min(7, p.participantStatus.rawValue))], isOrganizer: p.participantRole == .chair))
        }
        let avail = [-1: "not_supported", 0: "busy", 1: "free", 2: "tentative", 3: "unavailable"][e.availability.rawValue]
        let stat = [0: "none", 1: "confirmed", 2: "tentative", 3: "canceled"][e.status.rawValue]
        return CalEventData(
            id: e.eventIdentifier ?? e.calendarItemIdentifier, uid: e.calendarItemExternalIdentifier ?? e.calendarItemIdentifier,
            calendarId: e.calendar.calendarIdentifier, calendarName: e.calendar.title, title: e.title ?? "", start: start, end: end,
            allDay: e.isAllDay, tz: tz, location: e.location, notes: e.notes, url: e.url?.absoluteString, recurrence: rule, alarms: alarms,
            attendees: attendees, isRecurring: e.hasRecurrenceRules, isDetached: e.isDetached,
            occurrence: e.hasRecurrenceRules || e.isDetached ? (e.occurrenceDate ?? e.startDate) : nil,
            availability: avail, status: stat, lastModified: e.lastModifiedDate)
    }

    private func queryEvents(from: Date, to: Date, calendars: [EKCalendar]?) -> [EKEvent] {
        let pred = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
        var evs = store.events(matching: pred)
        if evs.isEmpty {
            // The first read right after authorization can come back empty: refresh once and retry.
            store.refreshSourcesIfNecessary()
            Thread.sleep(forTimeInterval: 0.4)
            evs = store.events(matching: pred)
        }
        return evs
    }

    func occurrences(from: Date, to: Date, calendarIds: [String]?) throws -> [CalEventData] {
        var cals: [EKCalendar]? = nil
        if let ids = calendarIds, !ids.isEmpty { cals = try ids.map { try resolveCalendar($0) } }
        return queryEvents(from: from, to: to, calendars: cals).map { conv($0) }
    }

    private func findEK(id: String, occurrence: Date?) -> EKEvent? {
        var base: EKEvent? = store.event(withIdentifier: id)
        if base == nil, let item = store.calendarItem(withIdentifier: id) as? EKEvent { base = item }
        if base == nil { base = store.calendarItems(withExternalIdentifier: id).compactMap { $0 as? EKEvent }.first }
        guard let b = base else { return nil }
        guard let occ = occurrence, b.hasRecurrenceRules || b.isDetached else { return b }
        let ext = b.calendarItemExternalIdentifier
        let evs = queryEvents(from: occ.addingTimeInterval(-86400), to: occ.addingTimeInterval(2 * 86400), calendars: [b.calendar])
        return evs.first { e in
            (e.eventIdentifier == b.eventIdentifier || (ext != nil && e.calendarItemExternalIdentifier == ext))
                && (abs((e.occurrenceDate ?? e.startDate).timeIntervalSince(occ)) < 1 || abs(e.startDate.timeIntervalSince(occ)) < 1)
        }
    }

    func find(id: String, occurrence: Date?) throws -> CalEventData? { findEK(id: id, occurrence: occurrence).map { conv($0) } }

    private func makeRule(_ r: CalRuleData) -> EKRecurrenceRule {
        let freq: EKRecurrenceFrequency = ["daily": .daily, "weekly": .weekly, "monthly": .monthly, "yearly": .yearly][r.frequency] ?? .daily
        let days: [EKRecurrenceDayOfWeek]? = r.daysOfWeek?.compactMap { n in
            calWeekdayNames.firstIndex(of: n).flatMap { EKWeekday(rawValue: $0 + 1) }.map { EKRecurrenceDayOfWeek($0) }
        }
        var end: EKRecurrenceEnd? = nil
        if let c = r.count { end = EKRecurrenceEnd(occurrenceCount: c) } else if let u = r.until { end = EKRecurrenceEnd(end: u) }
        return EKRecurrenceRule(recurrenceWith: freq, interval: r.interval, daysOfTheWeek: days, daysOfTheMonth: nil, monthsOfTheYear: nil,
                                weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end)
    }

    private func setAlarms(_ ev: EKEvent, _ minutes: [Int]) {
        for a in ev.alarms ?? [] { ev.removeAlarm(a) }
        for m in minutes { ev.addAlarm(EKAlarm(relativeOffset: -Double(m) * 60)) }
    }

    func create(_ i: CalInput) throws -> CalEventData {
        let ev = EKEvent(eventStore: store)
        let cal: EKCalendar
        if let cid = i.calendarId { cal = try resolveCalendar(cid) }
        else if let d = store.defaultCalendarForNewEvents, !isReadOnly(d) { cal = d }
        else if let w = store.calendars(for: .event).first(where: { !isReadOnly($0) }) { cal = w }
        else { throw HelperError.invalid("read_only_calendar: no writable calendar is available") }
        if isReadOnly(cal) { throw calReadOnlyError(cal.title, typeName(cal)) }
        ev.calendar = cal
        ev.title = i.title
        ev.isAllDay = i.allDay
        ev.startDate = i.start
        ev.endDate = i.allDay ? i.end.addingTimeInterval(-1) : i.end
        if !i.allDay { ev.timeZone = i.tz }
        ev.location = i.location
        ev.notes = i.notes
        if let u = i.url { guard let url = URL(string: u) else { throw HelperError.invalid("Invalid url") }; ev.url = url }
        setAlarms(ev, i.alarms)
        if let r = i.recurrence { ev.addRecurrenceRule(makeRule(r)) }
        do { try store.save(ev, span: .thisEvent, commit: true) } catch { throw HelperError.invalid("EventKit refused to save the event: \(error.localizedDescription)") }
        return conv(ev)
    }

    func update(id: String, occurrence: Date?, patch: CalPatch, span: CalSpan) throws -> CalEventData {
        guard let ev = findEK(id: id, occurrence: occurrence) else { throw HelperError.notFound("Event not found: \(id)") }
        if isReadOnly(ev.calendar) { throw calReadOnlyError(ev.calendar.title, typeName(ev.calendar)) }
        if let t = patch.title { ev.title = t }
        if patch.touchesTime, let s = patch.start, let e = patch.end, let ad = patch.allDay {
            ev.isAllDay = ad
            ev.startDate = s
            ev.endDate = ad ? e.addingTimeInterval(-1) : e
            if !ad, let tz = patch.tz { ev.timeZone = tz }
        }
        switch patch.location { case .set(let v): ev.location = v; case .clear: ev.location = nil; case .keep: break }
        switch patch.notes { case .set(let v): ev.notes = v; case .clear: ev.notes = nil; case .keep: break }
        switch patch.url {
        case .set(let v): guard let u = URL(string: v) else { throw HelperError.invalid("Invalid url") }; ev.url = u
        case .clear: ev.url = nil
        case .keep: break
        }
        if let a = patch.alarms { setAlarms(ev, a) }
        if let cid = patch.calendarId {
            let c = try resolveCalendar(cid)
            if isReadOnly(c) { throw calReadOnlyError(c.title, typeName(c)) }
            ev.calendar = c
        }
        switch patch.recurrence {
        case .set(let r): for x in ev.recurrenceRules ?? [] { ev.removeRecurrenceRule(x) }; ev.addRecurrenceRule(makeRule(r))
        case .clear: for x in ev.recurrenceRules ?? [] { ev.removeRecurrenceRule(x) }
        case .keep: break
        }
        do { try store.save(ev, span: span == .future_events ? .futureEvents : .thisEvent, commit: true) }
        catch { throw HelperError.invalid("EventKit refused to save the change: \(error.localizedDescription)") }
        return conv(ev)
    }

    func delete(id: String, occurrence: Date?, span: CalSpan) throws {
        guard let ev = findEK(id: id, occurrence: occurrence) else { throw HelperError.notFound("Event not found: \(id)") }
        if isReadOnly(ev.calendar) { throw calReadOnlyError(ev.calendar.title, typeName(ev.calendar)) }
        do { try store.remove(ev, span: span == .future_events ? .futureEvents : .thisEvent, commit: true) }
        catch { throw HelperError.invalid("EventKit refused to delete the event: \(error.localizedDescription)") }
    }
}

// MARK: - Fake in-memory store (synthetic data only)

struct CalFakeCalendar: Codable {
    var id: String
    var name: String
    var color: String
    var account: String
    var accountType: String
    var readOnly: Bool
    var subscribed: Bool
}

struct CalFakeEvent: Codable {
    var id: String
    var uid: String
    var calendarId: String
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var tz: String
    var location: String?
    var notes: String?
    var url: String?
    var alarms: [Int]
    var attendees: [CalAttendeeOut]
    var rule: CalRuleData?
    var exdates: [Date]
    var detachedFrom: String?
    var occurrence: Date?
}

struct CalFakeState: Codable {
    var calendars: [CalFakeCalendar]
    var events: [CalFakeEvent]
    var nextId: Int
}

final class CalFakeStore: CalStore {
    var state: CalFakeState
    let statePath: String?
    var backendName: String { "fake" }

    init() {
        let path = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_STATE"]
        statePath = (path?.isEmpty ?? true) ? nil : path
        if let p = statePath, let data = FileManager.default.contents(atPath: p), let s = try? JSON.decoder().decode(CalFakeState.self, from: data) {
            state = s
        } else {
            state = CalFakeStore.seed()
        }
    }

    static func seed() -> CalFakeState {
        func d(_ s: String) -> Date { parseISO8601(s) ?? Date(timeIntervalSince1970: 0) }
        let cals = [
            CalFakeCalendar(id: "fake-cal-personal", name: "Personal", color: "#1BADF8", account: "Local", accountType: "local", readOnly: false, subscribed: false),
            CalFakeCalendar(id: "fake-cal-work", name: "Work", color: "#FF9500", account: "Example Exchange", accountType: "exchange", readOnly: false, subscribed: false),
            CalFakeCalendar(id: "fake-cal-holidays", name: "Holidays", color: "#34C759", account: "Subscribed", accountType: "subscription", readOnly: true, subscribed: true),
        ]
        func ev(_ id: String, _ cal: String, _ title: String, _ s: String, _ e: String, allDay: Bool = false, tz: String, location: String? = nil, notes: String? = nil,
                url: String? = nil, alarms: [Int] = [], attendees: [CalAttendeeOut] = [], rule: CalRuleData? = nil) -> CalFakeEvent {
            CalFakeEvent(id: "fake-evt-\(id)", uid: "fake-uid-\(id)@example.invalid", calendarId: cal, title: title, start: d(s), end: d(e), allDay: allDay, tz: tz,
                         location: location, notes: notes, url: url, alarms: alarms, attendees: attendees, rule: rule, exdates: [], detachedFrom: nil, occurrence: nil)
        }
        let events = [
            ev("standup", "fake-cal-work", "Team standup", "2026-02-23T09:00:00-05:00", "2026-02-23T09:30:00-05:00", tz: "America/New_York", location: "Video call", alarms: [10],
               rule: CalRuleData(frequency: "weekly", interval: 1, daysOfWeek: ["mon"], count: nil, until: nil)),
            ev("holiday", "fake-cal-work", "Company day off", "2026-03-10T00:00:00Z", "2026-03-11T00:00:00Z", allDay: true, tz: "UTC"),
            ev("dentist", "fake-cal-personal", "Dentist", "2026-03-05T14:30:00+01:00", "2026-03-05T15:15:00+01:00", tz: "Europe/Paris",
               location: "12 Example Street, Paris", notes: "Bring the insurance card", url: "https://example.com/appointment", alarms: [60]),
            ev("review", "fake-cal-work", "Project review", "2026-03-04T16:00:00+01:00", "2026-03-04T17:00:00+01:00", tz: "Europe/Paris", location: "Room 4",
               attendees: [CalAttendeeOut(name: "Alice Example", email: "alice@example.com", status: "accepted", isOrganizer: true),
                           CalAttendeeOut(name: "Bob Example", email: "bob@example.com", status: "pending", isOrganizer: false)]),
            ev("trip", "fake-cal-personal", "Weekend trip", "2026-03-14T00:00:00Z", "2026-03-16T00:00:00Z", allDay: true, tz: "UTC"),
            ev("run", "fake-cal-personal", "Morning run", "2026-03-27T07:00:00+01:00", "2026-03-27T07:30:00+01:00", tz: "Europe/Paris",
               rule: CalRuleData(frequency: "daily", interval: 1, daysOfWeek: nil, count: 5, until: nil)),
            ev("rent", "fake-cal-personal", "Rent reminder", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", allDay: true, tz: "UTC",
               rule: CalRuleData(frequency: "monthly", interval: 1, daysOfWeek: nil, count: 12, until: nil)),
            ev("mayday", "fake-cal-holidays", "Public holiday", "2026-05-01T00:00:00Z", "2026-05-02T00:00:00Z", allDay: true, tz: "UTC"),
        ]
        return CalFakeState(calendars: cals, events: events, nextId: 1)
    }

    func persist() {
        guard let p = statePath, let data = try? JSON.encoder().encode(state) else { return }
        try? data.write(to: URL(fileURLWithPath: p), options: .atomic)
    }

    func authStatus() -> String { ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_AUTH"] ?? "granted" }
    func requestAccess() async throws -> String { authStatus() }
    func fresh() -> CalStore { CalFakeStore() }

    func calendars() throws -> [CalInfoOut] {
        state.calendars.map { CalInfoOut(id: $0.id, name: $0.name, color: $0.color, components: ["VEVENT"], readOnly: $0.readOnly, account: $0.account,
                                         accountType: $0.accountType, type: $0.accountType, subscribed: $0.subscribed) }
    }

    func calendar(_ idOrName: String) throws -> CalFakeCalendar {
        if let c = state.calendars.first(where: { $0.id == idOrName }) { return c }
        let by = state.calendars.filter { $0.name.lowercased() == idOrName.lowercased() }
        if by.count == 1 { return by[0] }
        throw HelperError.notFound("Calendar not found: \(idOrName)")
    }

    /// Start dates of every occurrence of the event up to `limit` (inclusive).
    func starts(_ e: CalFakeEvent, upTo limit: Date) -> [Date] {
        guard let r = e.rule else { return [e.start] }
        let tz = TimeZone(identifier: e.tz) ?? TimeZone.current
        let cal = calGregorian(tz)
        var out: [Date] = []
        func accept(_ d: Date) -> Bool { // false = stop
            if d > limit { return false }
            if let u = r.until, d > u { return false }
            if let c = r.count, out.count >= c { return false }
            out.append(d)
            return true
        }
        switch r.frequency {
        case "weekly" where r.daysOfWeek != nil:
            let wanted = Set((r.daysOfWeek ?? []).compactMap { calWeekdayNames.firstIndex(of: $0).map { $0 + 1 } })
            let startDay = cal.startOfDay(for: e.start)
            let startWd = cal.component(.weekday, from: e.start)
            let t = cal.dateComponents([.hour, .minute, .second], from: e.start)
            var n = 0
            while n < 20000 {
                guard let day = cal.date(byAdding: .day, value: n, to: startDay) else { break }
                if day > limit.addingTimeInterval(86400) { break }
                let weekIdx = (n + startWd - 1) / 7
                if weekIdx % r.interval == 0, wanted.contains(cal.component(.weekday, from: day)),
                   let occ = cal.date(bySettingHour: t.hour ?? 0, minute: t.minute ?? 0, second: t.second ?? 0, of: day), occ >= e.start {
                    if !accept(occ) { break }
                }
                n += 1
            }
        default:
            let unit: Calendar.Component = ["daily": .day, "weekly": .weekOfYear, "monthly": .month, "yearly": .year][r.frequency] ?? .day
            var k = 0
            while k < 20000 {
                guard let occ = cal.date(byAdding: unit, value: k * r.interval, to: e.start) else { break }
                if !accept(occ) { break }
                k += 1
            }
        }
        return out
    }

    func data(_ e: CalFakeEvent, start: Date? = nil) -> CalEventData {
        let cal = state.calendars.first { $0.id == e.calendarId }
        let dur = e.end.timeIntervalSince(e.start)
        let s = start ?? e.start
        let recurring = e.rule != nil
        return CalEventData(
            id: e.id, uid: e.uid, calendarId: e.calendarId, calendarName: cal?.name ?? "", title: e.title, start: s, end: s.addingTimeInterval(dur), allDay: e.allDay,
            tz: TimeZone(identifier: e.tz) ?? TimeZone.current, location: e.location, notes: e.notes, url: e.url, recurrence: e.rule, alarms: e.alarms,
            attendees: e.attendees, isRecurring: recurring || e.detachedFrom != nil, isDetached: e.detachedFrom != nil,
            occurrence: recurring ? s : e.occurrence, availability: "busy", status: "confirmed", lastModified: nil)
    }

    func occurrences(from: Date, to: Date, calendarIds: [String]?) throws -> [CalEventData] {
        var allowed: Set<String>? = nil
        if let ids = calendarIds, !ids.isEmpty { allowed = Set(try ids.map { try calendar($0).id }) }
        var out: [CalEventData] = []
        for e in state.events {
            if let a = allowed, !a.contains(e.calendarId) { continue }
            let dur = e.end.timeIntervalSince(e.start)
            for s in starts(e, upTo: to) {
                if s >= to || s.addingTimeInterval(dur) <= from { continue }
                if e.exdates.contains(where: { abs($0.timeIntervalSince(s)) < 1 }) { continue }
                out.append(data(e, start: s))
            }
        }
        return out
    }

    struct Resolved { let index: Int; let occurrence: Date? }

    func resolve(id: String, occurrence: Date?) -> Resolved? {
        let cands = state.events.indices.filter { state.events[$0].id == id || state.events[$0].uid == id }
        guard let first = cands.first else { return nil }
        let uid = state.events[first].uid
        if let occ = occurrence {
            if let di = state.events.indices.first(where: { state.events[$0].uid == uid && state.events[$0].detachedFrom != nil && abs((state.events[$0].occurrence ?? .distantPast).timeIntervalSince(occ)) < 1 }) {
                return Resolved(index: di, occurrence: occ)
            }
            guard let mi = state.events.indices.first(where: { state.events[$0].uid == uid && state.events[$0].detachedFrom == nil }) else { return nil }
            let m = state.events[mi]
            guard m.rule != nil else { return Resolved(index: mi, occurrence: nil) }
            guard starts(m, upTo: occ.addingTimeInterval(1)).contains(where: { abs($0.timeIntervalSince(occ)) < 1 }),
                  !m.exdates.contains(where: { abs($0.timeIntervalSince(occ)) < 1 }) else { return nil }
            return Resolved(index: mi, occurrence: occ)
        }
        let pick = cands.first(where: { state.events[$0].id == id }) ?? cands.first(where: { state.events[$0].detachedFrom == nil }) ?? first
        let ev = state.events[pick]
        return Resolved(index: pick, occurrence: ev.rule != nil ? ev.start : nil)
    }

    func find(id: String, occurrence: Date?) throws -> CalEventData? {
        guard let r = resolve(id: id, occurrence: occurrence) else { return nil }
        let e = state.events[r.index]
        return data(e, start: e.rule != nil ? r.occurrence : nil)
    }

    func writable(_ calId: String) throws -> CalFakeCalendar {
        let c = try calendar(calId)
        if c.readOnly { throw calReadOnlyError(c.name, c.accountType) }
        return c
    }

    func create(_ i: CalInput) throws -> CalEventData {
        let cal = try writable(i.calendarId ?? "fake-cal-personal")
        let n = state.nextId
        state.nextId += 1
        let e = CalFakeEvent(id: "fake-evt-new-\(n)", uid: "fake-uid-new-\(n)@example.invalid", calendarId: cal.id, title: i.title, start: i.start, end: i.end,
                             allDay: i.allDay, tz: i.tz.identifier, location: i.location, notes: i.notes, url: i.url, alarms: i.alarms, attendees: [],
                             rule: i.recurrence, exdates: [], detachedFrom: nil, occurrence: nil)
        state.events.append(e)
        persist()
        return data(e, start: e.start)
    }

    func apply(_ patch: CalPatch, to e: inout CalFakeEvent) throws {
        if let t = patch.title { e.title = t }
        if patch.touchesTime, let s = patch.start, let en = patch.end, let ad = patch.allDay {
            e.start = s; e.end = en; e.allDay = ad
            if let tz = patch.tz { e.tz = tz.identifier }
        }
        switch patch.location { case .set(let v): e.location = v; case .clear: e.location = nil; case .keep: break }
        switch patch.notes { case .set(let v): e.notes = v; case .clear: e.notes = nil; case .keep: break }
        switch patch.url { case .set(let v): e.url = v; case .clear: e.url = nil; case .keep: break }
        if let a = patch.alarms { e.alarms = a }
        if let c = patch.calendarId { e.calendarId = try writable(c).id }
        switch patch.recurrence { case .set(let r): e.rule = r; case .clear: e.rule = nil; case .keep: break }
    }

    func update(id: String, occurrence: Date?, patch: CalPatch, span: CalSpan) throws -> CalEventData {
        guard let r = resolve(id: id, occurrence: occurrence) else { throw HelperError.notFound("Event not found: \(id)") }
        _ = try writable(state.events[r.index].calendarId)
        var master = state.events[r.index]
        guard let occ = r.occurrence, master.rule != nil else {
            // Standalone or detached event: apply directly.
            try apply(patch, to: &master)
            state.events[r.index] = master
            persist()
            return data(master, start: master.rule != nil ? master.start : nil)
        }
        let dur = master.end.timeIntervalSince(master.start)
        switch span {
        case .this_event:
            if case .keep = patch.recurrence {} else { throw HelperError.invalid("The recurrence of a single occurrence cannot be changed; use span future_events") }
            let n = state.nextId
            state.nextId += 1
            var det = master
            det.id = "fake-evt-det-\(n)"
            det.rule = nil
            det.exdates = []
            det.detachedFrom = master.id
            det.occurrence = occ
            det.start = occ
            det.end = occ.addingTimeInterval(dur)
            try apply(patch, to: &det)
            state.events[r.index].exdates.append(occ)
            state.events.append(det)
            persist()
            return data(det, start: nil)
        case .future_events:
            if abs(occ.timeIntervalSince(master.start)) < 1 {
                try apply(patch, to: &master)
                state.events[r.index] = master
                persist()
                return data(master, start: master.start)
            }
            // Split: truncate the old series before `occ`, start a new series at `occ` with the changes.
            let before = starts(master, upTo: occ.addingTimeInterval(-1)).count
            var newer = master
            let n = state.nextId
            state.nextId += 1
            newer.id = "fake-evt-new-\(n)"
            newer.uid = "fake-uid-new-\(n)@example.invalid"
            newer.start = occ
            newer.end = occ.addingTimeInterval(dur)
            newer.exdates = master.exdates.filter { $0 >= occ }
            if var rule = newer.rule, let c = rule.count { rule.count = max(1, c - before); newer.rule = rule }
            try apply(patch, to: &newer)
            var old = master
            if var rule = old.rule { rule.count = nil; rule.until = occ.addingTimeInterval(-1); old.rule = rule }
            state.events[r.index] = old
            state.events.append(newer)
            persist()
            return data(newer, start: newer.start)
        }
    }

    func delete(id: String, occurrence: Date?, span: CalSpan) throws {
        guard let r = resolve(id: id, occurrence: occurrence) else { throw HelperError.notFound("Event not found: \(id)") }
        let e = state.events[r.index]
        _ = try writable(e.calendarId)
        guard let occ = r.occurrence, e.rule != nil else {
            state.events.remove(at: r.index)
            persist()
            return
        }
        switch span {
        case .this_event:
            state.events[r.index].exdates.append(occ)
        case .future_events:
            if abs(occ.timeIntervalSince(e.start)) < 1 {
                state.events.removeAll { $0.id == e.id || $0.detachedFrom == e.id }
            } else {
                if var rule = state.events[r.index].rule { rule.count = nil; rule.until = occ.addingTimeInterval(-1); state.events[r.index].rule = rule }
                state.events.removeAll { $0.detachedFrom == e.id && ($0.occurrence ?? .distantPast) >= occ }
            }
        }
        persist()
    }
}

// MARK: - Output envelopes

struct CalAuthOut: Encodable { let status: String; let backend: String }
struct CalListCalendarsOut: Encodable { let calendars: [CalInfoOut] }
struct CalRangeOut: Encodable { let start: String; let end: String }
struct CalListEventsOut: Encodable {
    let events: [CalEventOut]
    let total: Int
    let truncated: Bool
    let range: CalRangeOut
}
struct CalGetOut: Encodable { let event: CalEventOut }
struct CalCreateOut: Encodable { let status: String; let verified: Bool; let event: CalEventOut }
struct CalUpdateOut: Encodable {
    let status: String // updated | not_applied
    let verified: Bool
    let span: String
    let mismatches: [String]
    let seriesOccurrencesChecked: Int
    let seriesOccurrencesMatching: Int
    let event: CalEventOut?
}
struct CalDeleteOut: Encodable {
    let status: String // deleted | not_deleted
    let verified: Bool
    let span: String
    let deletedId: String
    let occurrenceDate: String?
    let remainingOccurrences: Int
    let checkedUntil: String
}

// MARK: - Handlers

func calMakeStore() -> CalStore {
    ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE"] == "1" ? CalFakeStore() : CalEKStore()
}

func calStartWatchdog(_ seconds: Int) -> DispatchWorkItem {
    let item = DispatchWorkItem {
        let body = "{\"error\":{\"code\":\"internal\",\"message\":\"calendar helper timed out after \(seconds) s\"},\"ok\":false}\n"
        FileHandle.standardOutput.write(Data(body.utf8))
        exit(0)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(seconds), execute: item)
    return item
}

func calRequireAccess(_ store: CalStore) throws {
    let st = store.authStatus()
    guard st == "granted" else {
        throw HelperError.permission("Calendar access is not granted (status: \(st)). Open System Settings > Privacy & Security > Calendars and allow full access for the application that launches apple-mcp (add it with + if it is not listed).")
    }
}

func calParseOccurrence(_ p: CalPayload, _ tz: TimeZone) throws -> Date? {
    guard let s = p.string("occurrenceDate") else { return nil }
    return try calParse(s, tz).date
}

func calSpan(_ p: CalPayload) throws -> CalSpan {
    guard let s = p.string("span") else { return .this_event }
    guard let v = CalSpan(rawValue: s) else { throw HelperError.invalid("span must be this_event or future_events") }
    return v
}

func calSameInstant(_ a: Date, _ b: Date) -> Bool { abs(a.timeIntervalSince(b)) < 1 }

func calMatchesText(_ e: CalEventData, _ text: String) -> Bool {
    let q = text.lowercased()
    return [e.title, e.location ?? "", e.notes ?? ""].contains { $0.lowercased().contains(q) }
}

func calListEvents(_ store: CalStore, _ p: CalPayload) throws -> CalListEventsOut {
    let tz = try calZone(p.string("timezone"))
    guard let s = p.string("start"), let e = p.string("end") else { throw HelperError.invalid("start and end are required") }
    let start = try calParse(s, tz).date
    let endParsed = try calParse(e, tz)
    let end = endParsed.dateOnly ? (calGregorian(tz).date(byAdding: .day, value: 1, to: endParsed.date) ?? endParsed.date) : endParsed.date
    guard end > start else { throw HelperError.invalid("end must be after start") }
    guard end.timeIntervalSince(start) <= 366 * 86400 + 3600 else { throw HelperError.invalid("The range must not exceed 366 days") }
    let limit = max(1, min(200, p.int("limit") ?? 50))
    var evs = try store.occurrences(from: start, to: end, calendarIds: p.strings("calendarIds"))
    if let t = p.string("text"), !t.isEmpty { evs = evs.filter { calMatchesText($0, t) } }
    evs.sort { $0.start != $1.start ? $0.start < $1.start : $0.title < $1.title }
    let offset = max(0, p.int("offset") ?? 0)
    let page = Array(evs.dropFirst(offset).prefix(limit))
    return CalListEventsOut(events: page.map(calRender), total: evs.count, truncated: offset + page.count < evs.count, range: CalRangeOut(start: calIso(start, tz), end: calIso(end, tz)))
}

/// Looks the event up and refuses ambiguous single-occurrence writes on a recurring series.
func calFindForWrite(_ store: CalStore, _ p: CalPayload, span: CalSpan) throws -> (CalEventData, Date?) {
    guard let id = p.string("id"), !id.isEmpty else { throw HelperError.invalid("id is required") }
    let occ = try calParseOccurrence(p, TimeZone.current)
    guard let ev = try store.find(id: id, occurrence: occ) else {
        throw HelperError.notFound(occ == nil ? "Event not found: \(id)" : "No occurrence of event \(id) starts at \(p.string("occurrenceDate") ?? "")")
    }
    if ev.isRecurring && occ == nil && span == .this_event {
        throw HelperError.invalid("occurrenceDate is required to change or delete one occurrence of a recurring event (pass the occurrenceDate returned by calendar_list_events), or use span future_events to affect the whole series from its first occurrence")
    }
    return (ev, occ)
}

func calOccurrenceKey(_ e: CalEventData) -> Date { e.occurrence ?? e.start }

func calSeries(_ store: CalStore, uid: String, from: Date, days: Int, calendarId: String?) throws -> [CalEventData] {
    let all = try store.occurrences(from: from, to: from.addingTimeInterval(Double(days) * 86400), calendarIds: calendarId.map { [$0] })
    return all.filter { $0.uid == uid }
}

func calDelete(_ store: CalStore, _ p: CalPayload) throws -> CalDeleteOut {
    let span = try calSpan(p)
    let (before, occ) = try calFindForWrite(store, p, span: span)
    let key = calOccurrenceKey(before)
    try store.delete(id: before.id, occurrence: occ ?? (before.isRecurring ? key : nil), span: span)
    // Honest verification: read again from a fresh store instance.
    let f = store.fresh()
    var remaining = 0
    var checkedUntil = key
    if before.isRecurring {
        checkedUntil = key.addingTimeInterval(400 * 86400)
        let series = try calSeries(f, uid: before.uid, from: key.addingTimeInterval(-1), days: 401, calendarId: nil)
        if span == .this_event { remaining = series.filter { calSameInstant(calOccurrenceKey($0), key) }.count }
        else { remaining = series.filter { calOccurrenceKey($0) >= key.addingTimeInterval(-1) }.count }
    } else {
        checkedUntil = before.end
        let near = try f.occurrences(from: before.start.addingTimeInterval(-60), to: before.end.addingTimeInterval(60), calendarIds: nil)
        remaining = near.filter { $0.id == before.id }.count
        if remaining == 0, try f.find(id: before.id, occurrence: nil) != nil { remaining = 1 }
    }
    let gone = remaining == 0
    return CalDeleteOut(status: gone ? "deleted" : "not_deleted", verified: true, span: span.rawValue, deletedId: before.id,
                        occurrenceDate: before.isRecurring ? calIso(key, before.tz) : nil, remainingOccurrences: remaining, checkedUntil: calIso(checkedUntil, before.tz))
}

func calUpdate(_ store: CalStore, _ p: CalPayload) throws -> CalUpdateOut {
    let span = try calSpan(p)
    let (before, occ) = try calFindForWrite(store, p, span: span)
    let patch = try calBuildPatch(p, existing: before)
    let key = calOccurrenceKey(before)
    let updated = try store.update(id: before.id, occurrence: occ ?? (before.isRecurring ? key : nil), patch: patch, span: span)
    let f = store.fresh()
    let lookupKey: Date? = updated.isRecurring ? calOccurrenceKey(updated) : nil
    var after = try f.find(id: updated.id, occurrence: lookupKey)
    if after == nil {
        after = try f.occurrences(from: updated.start.addingTimeInterval(-60), to: updated.end.addingTimeInterval(60), calendarIds: nil)
            .first { $0.uid == updated.uid || $0.id == updated.id }
    }
    guard let a = after else {
        return CalUpdateOut(status: "not_applied", verified: true, span: span.rawValue, mismatches: ["event_not_found_after_save"], seriesOccurrencesChecked: 0, seriesOccurrencesMatching: 0, event: nil)
    }
    var mismatches: [String] = []
    func same(_ x: String?, _ y: String?) -> Bool { (x ?? "") == (y ?? "") }
    if let t = patch.title, a.title != t { mismatches.append("title") }
    switch patch.location { case .set(let v): if !same(a.location, v) { mismatches.append("location") }; case .clear: if !same(a.location, nil) { mismatches.append("location") }; case .keep: break }
    switch patch.notes { case .set(let v): if !same(a.notes, v) { mismatches.append("description") }; case .clear: if !same(a.notes, nil) { mismatches.append("description") }; case .keep: break }
    switch patch.url { case .set(let v): if !same(a.url, v) && URL(string: v)?.absoluteString != a.url { mismatches.append("url") }; case .clear: if !same(a.url, nil) { mismatches.append("url") }; case .keep: break }
    if let s = patch.start, !calSameInstant(a.start, s) { mismatches.append("start") }
    if let e = patch.end, !calSameInstant(a.end, e) { mismatches.append("end") }
    if let ad = patch.allDay, a.allDay != ad { mismatches.append("allDay") }
    if let al = patch.alarms, al.sorted() != a.alarms.sorted() { mismatches.append("alarms") }
    if let c = patch.calendarId, a.calendarId != c && a.calendarName.lowercased() != c.lowercased() { mismatches.append("calendarId") }
    var checked = 0
    var matching = 0
    if span == .future_events && updated.isRecurring, let title = patch.title {
        let series = try calSeries(f, uid: a.uid, from: calOccurrenceKey(a).addingTimeInterval(-1), days: 401, calendarId: nil)
        checked = series.count
        matching = series.filter { $0.title == title }.count
        if matching != checked { mismatches.append("series_occurrences") }
        if before.uid != a.uid {
            let old = try calSeries(f, uid: before.uid, from: key.addingTimeInterval(-1), days: 401, calendarId: nil).filter { calOccurrenceKey($0) >= key.addingTimeInterval(-1) }
            if !old.isEmpty { mismatches.append("old_series_not_truncated") }
        }
    }
    return CalUpdateOut(status: mismatches.isEmpty ? "updated" : "not_applied", verified: true, span: span.rawValue, mismatches: mismatches,
                        seriesOccurrencesChecked: checked, seriesOccurrencesMatching: matching, event: calRender(a))
}

func handleCalendar(_ cmd: String, _ payload: Data) async throws -> any Encodable {
    let p = try CalPayload(payload)
    let watchdog = calStartWatchdog(max(1, min(120, p.int("timeoutSeconds") ?? 25)))
    defer { watchdog.cancel() }
    let store = calMakeStore()
    switch cmd {
    case "calendar.authStatus":
        // Passive: never prompts.
        return CalAuthOut(status: store.authStatus(), backend: store.backendName)
    case "calendar.requestAccess":
        // The only command allowed to show the macOS permission prompt. Never called from an MCP tool.
        return CalAuthOut(status: try await store.requestAccess(), backend: store.backendName)
    default:
        break
    }
    try calRequireAccess(store)
    switch cmd {
    case "calendar.listCalendars":
        return CalListCalendarsOut(calendars: try store.calendars())
    case "calendar.listEvents":
        return try calListEvents(store, p)
    case "calendar.getEvent":
        guard let id = p.string("id"), !id.isEmpty else { throw HelperError.invalid("id is required") }
        let occ = try calParseOccurrence(p, TimeZone.current)
        guard let ev = try store.find(id: id, occurrence: occ) else {
            throw HelperError.notFound(occ == nil ? "Event not found: \(id)" : "No occurrence of event \(id) starts at \(p.string("occurrenceDate") ?? "")")
        }
        return CalGetOut(event: calRender(ev))
    case "calendar.createEvent":
        let input = try calBuildInput(p)
        let created = try store.create(input)
        let f = store.fresh()
        let back = try f.find(id: created.id, occurrence: created.isRecurring ? created.start : nil)
        let verified = back != nil && back?.title == input.title && calSameInstant(back!.start, created.start)
        return CalCreateOut(status: verified ? "created" : "not_verified", verified: verified, event: calRender(back ?? created))
    case "calendar.updateEvent":
        return try calUpdate(store, p)
    case "calendar.deleteEvent":
        return try calDelete(store, p)
    default:
        throw HelperError.invalid("Unknown calendar command: \(cmd)")
    }
}
