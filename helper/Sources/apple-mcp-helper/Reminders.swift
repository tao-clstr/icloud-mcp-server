// Reminders handlers, routed here by the prefix "reminders.*".
//
// Two backends sit behind the `RemindersStore` protocol:
//   - EventKitRemindersStore: the real thing (EKEventStore). Only created after a passive authorization check.
//   - FakeRemindersStore: synthetic in-memory data, enabled with APPLE_MCP_HELPER_FAKE=1. Used by tests; it never
//     touches EventKit and never triggers a permission prompt. APPLE_MCP_HELPER_FAKE_STATE=<file> persists changes
//     between helper invocations, APPLE_MCP_HELPER_FAKE_AUTH overrides the reported status,
//     APPLE_MCP_HELPER_FAKE_EMPTY_FIRST=1 simulates the "first read is empty" EventKit quirk,
//     APPLE_MCP_HELPER_FAKE_DELAY_MS slows operations down (timeout tests).
//
// Every command runs under a watchdog (APPLE_MCP_HELPER_TIMEOUT_MS, default 20000 ms): on expiry the helper prints a
// failure envelope and exits, so it can never linger as an orphan. stdout carries only the JSON envelope.
import Foundation
@preconcurrency import EventKit
import CoreGraphics

// MARK: - DTOs (all JSON-serialisable)

struct RemListDTO: Codable, Sendable, Equatable {
    var id: String
    var name: String
    var color: String?
    var isDefault: Bool
    var allowsModification: Bool
    var source: String?
}

struct RemAlarmDTO: Codable, Sendable, Equatable {
    var at: String?
    var minutesBefore: Int?
}

struct RemRecurrenceDTO: Codable, Sendable, Equatable {
    var frequency: String
    var interval: Int
    var count: Int?
    var until: String?
}

struct RemReminderDTO: Codable, Sendable, Equatable {
    var id: String
    var externalId: String?
    var listId: String
    var listName: String
    var title: String
    var notes: String?
    var completed: Bool
    var completionDate: String?
    var due: String?
    var dueHasTime: Bool
    var priority: String
    var priorityValue: Int
    var url: String?
    var alarms: [RemAlarmDTO]
    var recurrence: RemRecurrenceDTO?
    var created: String?
    var modified: String?
}

struct RemListPage: Encodable { let reminders: [RemReminderDTO]; let total: Int; let count: Int; let limit: Int; let offset: Int; let hasMore: Bool }
struct RemLists: Encodable { let lists: [RemListDTO]; let count: Int }
struct RemOne: Encodable { let reminder: RemReminderDTO }
struct RemCompleteResult: Encodable { let reminder: RemReminderDTO; let changed: Bool }
struct RemDeleted: Encodable { let deleted: Bool; let id: String; let title: String }
struct RemOneList: Encodable { let list: RemListDTO }
struct RemAuth: Encodable { let status: String; let granted: Bool; let backend: String }
struct RemSelfTestResult: Encodable { let name: String; let pass: Bool; let detail: String? }
struct RemSelfTest: Encodable { let results: [RemSelfTestResult]; let allPass: Bool }

/// Type-erased result that is Sendable so it can cross the watchdog boundary.
struct RemBox: Encodable, @unchecked Sendable {
    let value: any Encodable
    init(_ v: any Encodable) { value = v }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}

// MARK: - Requests

struct RemListFilter: Decodable, Sendable {
    var list: String?
    var status: String?
    var dueFrom: String?
    var dueTo: String?
    var text: String?
    var priority: String?
    var sort: String?
    var order: String?
    var limit: Int?
    var offset: Int?
}

struct RemRecurrenceInput: Codable, Sendable, Equatable {
    var frequency: String
    var interval: Int?
    var count: Int?
    var until: String?
}

enum RemSet<T: Sendable>: Sendable {
    case unset
    case clear
    case value(T)
    var isSet: Bool { if case .unset = self { return false }; return true }
}

/// A partial change, used for both create (everything starts blank) and update.
struct RemPatch: Sendable {
    var title: String?
    var notes: RemSet<String> = .unset
    var list: String?
    var due: RemSet<String> = .unset
    var alarms: RemSet<[RemAlarmDTO]> = .unset
    var priority: String?
    var url: RemSet<String> = .unset
    var recurrence: RemSet<RemRecurrenceInput> = .unset
}

// MARK: - Dates

private func remGregorian() -> Calendar { var c = Calendar(identifier: .gregorian); c.timeZone = TimeZone.current; return c }

struct RemDue: Sendable { let date: Date; let hasTime: Bool }

func remParseDue(_ s: String) throws -> RemDue {
    let parts = s.split(separator: "-", omittingEmptySubsequences: false)
    if parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
       let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]) {
        let cal = remGregorian()
        var dc = DateComponents(); dc.year = y; dc.month = m; dc.day = d
        guard let date = cal.date(from: dc) else { throw HelperError.invalid("Invalid date: \(s)") }
        let back = cal.dateComponents([.year, .month, .day], from: date)
        guard back.year == y, back.month == m, back.day == d else { throw HelperError.invalid("Invalid calendar date: \(s)") }
        return RemDue(date: date, hasTime: false)
    }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return RemDue(date: d, hasTime: true) }
    f.formatOptions = [.withInternetDateTime]
    if let d = f.date(from: s) { return RemDue(date: d, hasTime: true) }
    throw HelperError.invalid("Invalid ISO 8601 date \"\(s)\". Use YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS with a UTC offset (Z or +01:00).")
}

func remFormat(_ date: Date, hasTime: Bool) -> String {
    if !hasTime {
        let c = remGregorian().dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    f.timeZone = TimeZone.current
    return f.string(from: date)
}

func remPriorityLabel(_ v: Int) -> String {
    if v == 0 { return "none" }
    if v <= 4 { return "high" }
    if v == 5 { return "medium" }
    return "low"
}

func remPriorityValue(_ s: String) throws -> Int {
    switch s {
    case "none": return 0
    case "high": return 1
    case "medium": return 5
    case "low": return 9
    default: throw HelperError.invalid("priority must be one of none, low, medium, high")
    }
}

func remPriorityRank(_ label: String) -> Int {
    switch label { case "high": return 1; case "medium": return 2; case "low": return 3; default: return 4 }
}

// MARK: - Validation helpers

func remBuildAlarms(alarm: String?, minutesBefore: Int?) throws -> [RemAlarmDTO] {
    var out: [RemAlarmDTO] = []
    if let a = alarm {
        let d = try remParseDue(a)
        guard d.hasTime else { throw HelperError.invalid("alarm needs a date-time with a UTC offset, not a bare date") }
        out.append(RemAlarmDTO(at: remFormat(d.date, hasTime: true), minutesBefore: nil))
    }
    if let m = minutesBefore {
        guard m >= 0, m <= 60 * 24 * 28 else { throw HelperError.invalid("alarmMinutesBefore must be between 0 and 40320") }
        out.append(RemAlarmDTO(at: nil, minutesBefore: m))
    }
    return out
}

func remValidateRecurrence(_ r: RemRecurrenceInput) throws {
    guard ["daily", "weekly", "monthly", "yearly"].contains(r.frequency) else { throw HelperError.invalid("recurrence.frequency must be daily, weekly, monthly or yearly") }
    if let i = r.interval, i < 1 || i > 999 { throw HelperError.invalid("recurrence.interval must be between 1 and 999") }
    if r.count != nil && r.until != nil { throw HelperError.invalid("recurrence: give count or until, not both") }
    if let c = r.count, c < 1 { throw HelperError.invalid("recurrence.count must be at least 1") }
    if let u = r.until { _ = try remParseDue(u) }
}

func remValidateURL(_ s: String) throws {
    guard let u = URL(string: s), u.scheme != nil else { throw HelperError.invalid("url is not a valid URL: \(s)") }
}

func remParsePatch(_ data: Data, requireId: Bool) throws -> (id: String?, patch: RemPatch) {
    let body = data.isEmpty ? Data("{}".utf8) : data
    guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { throw HelperError.invalid("Payload must be a JSON object") }
    let id = obj["id"] as? String
    if requireId && (id == nil || id!.isEmpty) { throw HelperError.invalid("id is required") }

    func str(_ k: String) throws -> RemSet<String> {
        guard let v = obj[k] else { return .unset }
        if v is NSNull { return .clear }
        if let s = v as? String { return .value(s) }
        throw HelperError.invalid("\(k) must be a string or null")
    }
    var p = RemPatch()
    if let t = obj["title"] {
        guard let s = t as? String else { throw HelperError.invalid("title must be a string") }
        guard !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw HelperError.invalid("title must not be empty") }
        p.title = s
    }
    p.notes = try str("notes")
    if let l = obj["list"] { guard let s = l as? String, !s.isEmpty else { throw HelperError.invalid("list must be a non-empty string") }; p.list = s }
    p.due = try str("due")
    if case .value(let d) = p.due { _ = try remParseDue(d) }
    p.url = try str("url")
    if case .value(let u) = p.url { try remValidateURL(u) }
    if let pr = obj["priority"] { guard let s = pr as? String else { throw HelperError.invalid("priority must be a string") }; _ = try remPriorityValue(s); p.priority = s }
    if obj["alarm"] != nil || obj["alarmMinutesBefore"] != nil {
        let a = obj["alarm"] as? String
        let m = obj["alarmMinutesBefore"] as? Int
        if let v = obj["alarm"], !(v is NSNull), a == nil { throw HelperError.invalid("alarm must be a string or null") }
        if let v = obj["alarmMinutesBefore"], !(v is NSNull), m == nil { throw HelperError.invalid("alarmMinutesBefore must be an integer or null") }
        p.alarms = .value(try remBuildAlarms(alarm: a, minutesBefore: m))
    }
    if let r = obj["recurrence"] {
        if r is NSNull { p.recurrence = .clear } else {
            guard let rd = try? JSONSerialization.data(withJSONObject: r), let ri = try? JSONDecoder().decode(RemRecurrenceInput.self, from: rd) else {
                throw HelperError.invalid("recurrence must be {frequency, interval?, count?, until?} or null")
            }
            try remValidateRecurrence(ri)
            p.recurrence = .value(ri)
        }
    }
    return (id, p)
}

func remAlarmsNeedDue(_ alarms: [RemAlarmDTO], due: String?) throws {
    if alarms.contains(where: { $0.minutesBefore != nil }) && due == nil {
        throw HelperError.invalid("alarmMinutesBefore needs a due date")
    }
}

// MARK: - Filtering and sorting (shared by both stores)

func remResolveLists(_ ref: String, _ lists: [RemListDTO]) throws -> [RemListDTO] {
    if let byId = lists.first(where: { $0.id == ref }) { return [byId] }
    let byName = lists.filter { $0.name.compare(ref, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame }
    if byName.isEmpty {
        throw HelperError.notFound("No reminders list named or identified \"\(ref)\". Available: " + lists.map { "\"\($0.name)\"" }.joined(separator: ", "))
    }
    return byName
}

func remApplyFilter(_ all: [RemReminderDTO], _ f: RemListFilter, lists: [RemListDTO]) throws -> [RemReminderDTO] {
    let status = f.status ?? "open"
    guard ["open", "completed", "all"].contains(status) else { throw HelperError.invalid("status must be open, completed or all") }
    if let p = f.priority { _ = try remPriorityValue(p) }
    let sort = f.sort ?? "due"
    guard ["due", "priority", "title", "created"].contains(sort) else { throw HelperError.invalid("sort must be due, priority, title or created") }
    let order = f.order ?? "asc"
    guard ["asc", "desc"].contains(order) else { throw HelperError.invalid("order must be asc or desc") }

    var listIds: Set<String>? = nil
    if let l = f.list { listIds = Set(try remResolveLists(l, lists).map { $0.id }) }
    let from = try f.dueFrom.map { try remParseDue($0) }
    var upperExclusive: Date? = nil
    var upperInclusive: Date? = nil
    if let t = f.dueTo {
        let d = try remParseDue(t)
        if d.hasTime { upperInclusive = d.date } else { upperExclusive = remGregorian().date(byAdding: .day, value: 1, to: d.date) }
    }
    let needle = f.text?.lowercased()

    var items = all.filter { r in
        if status == "open" && r.completed { return false }
        if status == "completed" && !r.completed { return false }
        if let ids = listIds, !ids.contains(r.listId) { return false }
        if let p = f.priority, r.priority != p { return false }
        if let n = needle, !n.isEmpty {
            let hay = (r.title + "\n" + (r.notes ?? "")).lowercased()
            if !hay.contains(n) { return false }
        }
        if from != nil || upperExclusive != nil || upperInclusive != nil {
            guard let ds = r.due, let d = try? remParseDue(ds) else { return false }
            if let fr = from, d.date < fr.date { return false }
            if let ue = upperExclusive, d.date >= ue { return false }
            if let ui = upperInclusive, d.date > ui { return false }
        }
        return true
    }

    let desc = order == "desc"
    func cmpDate(_ a: String?, _ b: String?) -> Int? {
        // nil = no value: always sorted last whatever the order; returns nil when both are missing.
        let da = a.flatMap { try? remParseDue($0) }?.date, db = b.flatMap { try? remParseDue($0) }?.date
        switch (da, db) {
        case (nil, nil): return 0
        case (nil, _): return 2
        case (_, nil): return -2
        case (let x?, let y?): return x == y ? 0 : (x < y ? (desc ? 1 : -1) : (desc ? -1 : 1))
        }
    }
    items.sort { a, b in
        var c = 0
        switch sort {
        case "due": c = cmpDate(a.due, b.due) ?? 0
        case "created": c = cmpDate(a.created, b.created) ?? 0
        case "priority":
            let x = remPriorityRank(a.priority), y = remPriorityRank(b.priority)
            c = x == y ? 0 : ((x < y) != desc ? -1 : 1)
        default:
            let r = a.title.localizedCaseInsensitiveCompare(b.title)
            c = r == .orderedSame ? 0 : ((r == .orderedAscending) != desc ? -1 : 1)
        }
        if c != 0 { return c < 0 }
        let t = a.title.localizedCaseInsensitiveCompare(b.title)
        if t != .orderedSame { return t == .orderedAscending }
        return a.id < b.id
    }
    return items
}

// MARK: - Store protocol

protocol RemindersStore: Sendable {
    func lists() async throws -> [RemListDTO]
    func allReminders() async throws -> [RemReminderDTO]
    func get(id: String) async throws -> RemReminderDTO
    func create(_ patch: RemPatch) async throws -> RemReminderDTO
    func update(id: String, _ patch: RemPatch) async throws -> RemReminderDTO
    func setCompleted(id: String, completed: Bool) async throws -> (RemReminderDTO, Bool)
    func delete(id: String) async throws -> RemReminderDTO
    func createList(name: String, color: String?) async throws -> RemListDTO
    /// Wait for a store change notification (or a short pause) so a cold store can finish loading.
    func settle(timeoutMs: Int) async
}

// MARK: - Fake store (synthetic data)

struct RemFakeState: Codable, Sendable {
    var lists: [RemListDTO]
    var reminders: [RemReminderDTO]
    var nextId: Int
}

final class FakeRemindersStore: RemindersStore, @unchecked Sendable {
    private let lock = NSLock()
    private var state: RemFakeState
    private let statePath: String?
    private var readCount = 0
    private let emptyFirst: Bool

    init() {
        let env = ProcessInfo.processInfo.environment
        statePath = env["APPLE_MCP_HELPER_FAKE_STATE"]
        emptyFirst = env["APPLE_MCP_HELPER_FAKE_EMPTY_FIRST"] == "1"
        if let p = statePath, let d = FileManager.default.contents(atPath: p), let s = try? JSONDecoder().decode(RemFakeState.self, from: d) {
            state = s
        } else {
            state = FakeRemindersStore.seed()
        }
    }

    static func seed() -> RemFakeState {
        let groceries = RemListDTO(id: "FAKE-LIST-GROCERIES", name: "Groceries", color: "#34C759", isDefault: true, allowsModification: true, source: "Fake")
        let work = RemListDTO(id: "FAKE-LIST-WORK", name: "Work", color: "#007AFF", isDefault: false, allowsModification: true, source: "Fake")
        func r(_ n: Int, _ list: RemListDTO, _ title: String, due: String? = nil, hasTime: Bool = true, prio: Int = 0, notes: String? = nil,
               done: Bool = false, url: String? = nil, alarms: [RemAlarmDTO] = [], rec: RemRecurrenceDTO? = nil) -> RemReminderDTO {
            RemReminderDTO(id: String(format: "FAKE-REM-%03d", n), externalId: String(format: "FAKE-EXT-%03d", n), listId: list.id, listName: list.name,
                           title: title, notes: notes, completed: done, completionDate: done ? "2029-12-01T10:00:00Z" : nil, due: due, dueHasTime: due != nil && hasTime,
                           priority: remPriorityLabel(prio), priorityValue: prio, url: url, alarms: alarms, recurrence: rec,
                           created: "2029-11-01T08:00:00Z", modified: "2029-11-02T08:00:00Z")
        }
        let reminders = [
            r(1, groceries, "Buy milk", due: "2030-01-15T09:00:00Z", prio: 1, notes: "Semi-skimmed", alarms: [RemAlarmDTO(at: nil, minutesBefore: 15)]),
            r(2, groceries, "Buy bread", due: "2030-01-16", hasTime: false),
            r(3, groceries, "Eggs", prio: 9),
            r(4, groceries, "Old receipt", due: "2029-11-30", hasTime: false, done: true),
            r(5, work, "Prepare report", due: "2030-02-01T14:30:00Z", prio: 5, rec: RemRecurrenceDTO(frequency: "weekly", interval: 1, count: nil, until: nil)),
            r(6, work, "-dash title", notes: "Title starts with a dash on purpose"),
            r(7, work, "Send invoice", due: "2030-01-10T08:00:00Z", url: "https://example.com/invoice"),
            r(8, work, "Review PR", done: true),
        ]
        return RemFakeState(lists: [groceries, work], reminders: reminders, nextId: 9)
    }

    private func save() {
        guard let p = statePath, let d = try? JSONEncoder().encode(state) else { return }
        FileManager.default.createFile(atPath: p, contents: d)
    }

    func settle(timeoutMs: Int) async { try? await Task.sleep(nanoseconds: UInt64(min(timeoutMs, 50)) * 1_000_000) }

    func lists() async throws -> [RemListDTO] { try syncLists() }
    func allReminders() async throws -> [RemReminderDTO] { try syncAll() }
    func get(id: String) async throws -> RemReminderDTO { try syncGet(id: id) }
    func create(_ patch: RemPatch) async throws -> RemReminderDTO { try syncCreate(patch) }
    func update(id: String, _ patch: RemPatch) async throws -> RemReminderDTO { try syncUpdate(id: id, patch) }
    func setCompleted(id: String, completed: Bool) async throws -> (RemReminderDTO, Bool) { try syncSetCompleted(id: id, completed: completed) }
    func delete(id: String) async throws -> RemReminderDTO { try syncDelete(id: id) }
    func createList(name: String, color: String?) async throws -> RemListDTO { try syncCreateList(name: name, color: color) }

    private func syncLists() throws -> [RemListDTO] {
        lock.lock(); defer { lock.unlock() }
        return state.lists
    }

    private func syncAll() throws -> [RemReminderDTO] {
        lock.lock(); defer { lock.unlock() }
        readCount += 1
        if emptyFirst && readCount == 1 { return [] }
        return state.reminders
    }

    private func index(_ id: String) throws -> Int {
        if let i = state.reminders.firstIndex(where: { $0.id == id }) { return i }
        if let i = state.reminders.firstIndex(where: { $0.externalId == id }) { return i }
        throw HelperError.notFound("No reminder with id \"\(id)\"")
    }

    private func syncGet(id: String) throws -> RemReminderDTO {
        lock.lock(); defer { lock.unlock() }
        return state.reminders[try index(id)]
    }

    private func apply(_ p: RemPatch, to r: inout RemReminderDTO) throws {
        if let t = p.title { r.title = t }
        switch p.notes { case .unset: break; case .clear: r.notes = nil; case .value(let v): r.notes = v }
        if let l = p.list {
            let found = try remResolveLists(l, state.lists)
            guard found.count == 1 else { throw HelperError.invalid("List name \"\(l)\" is ambiguous; use the list id") }
            r.listId = found[0].id; r.listName = found[0].name
        }
        switch p.due {
        case .unset: break
        case .clear: r.due = nil; r.dueHasTime = false
        case .value(let v): let d = try remParseDue(v); r.due = remFormat(d.date, hasTime: d.hasTime); r.dueHasTime = d.hasTime
        }
        if let pr = p.priority { r.priorityValue = try remPriorityValue(pr); r.priority = pr }
        switch p.url { case .unset: break; case .clear: r.url = nil; case .value(let v): r.url = v }
        switch p.alarms { case .unset: break; case .clear: r.alarms = []; case .value(let a): r.alarms = a }
        switch p.recurrence {
        case .unset: break
        case .clear: r.recurrence = nil
        case .value(let ri):
            r.recurrence = RemRecurrenceDTO(frequency: ri.frequency, interval: ri.interval ?? 1, count: ri.count,
                                            until: try ri.until.map { remFormat(try remParseDue($0).date, hasTime: false) })
        }
        if r.recurrence != nil && r.due == nil { throw HelperError.invalid("A recurring reminder needs a due date") }
        try remAlarmsNeedDue(r.alarms, due: r.due)
        r.modified = remFormat(Date(), hasTime: true)
    }

    private func syncCreate(_ patch: RemPatch) throws -> RemReminderDTO {
        lock.lock(); defer { lock.unlock() }
        guard let title = patch.title else { throw HelperError.invalid("title is required") }
        let target = try patch.list.map { try remResolveLists($0, state.lists) }
        if let t = target, t.count > 1 { throw HelperError.invalid("List name is ambiguous; use the list id") }
        guard let list = target?.first ?? state.lists.first(where: { $0.isDefault }) ?? state.lists.first else { throw HelperError.invalid("No list available") }
        var r = RemReminderDTO(id: String(format: "FAKE-REM-%03d", state.nextId), externalId: String(format: "FAKE-EXT-%03d", state.nextId),
                               listId: list.id, listName: list.name, title: title, notes: nil, completed: false, completionDate: nil, due: nil, dueHasTime: false,
                               priority: "none", priorityValue: 0, url: nil, alarms: [], recurrence: nil,
                               created: remFormat(Date(), hasTime: true), modified: remFormat(Date(), hasTime: true))
        try apply(patch, to: &r)
        state.nextId += 1
        state.reminders.append(r)
        save()
        return r
    }

    private func syncUpdate(id: String, _ patch: RemPatch) throws -> RemReminderDTO {
        lock.lock(); defer { lock.unlock() }
        let i = try index(id)
        var r = state.reminders[i]
        try apply(patch, to: &r)
        state.reminders[i] = r
        save()
        return r
    }

    private func syncSetCompleted(id: String, completed: Bool) throws -> (RemReminderDTO, Bool) {
        lock.lock(); defer { lock.unlock() }
        let i = try index(id)
        var r = state.reminders[i]
        if r.completed == completed { return (r, false) }
        r.completed = completed
        r.completionDate = completed ? remFormat(Date(), hasTime: true) : nil
        state.reminders[i] = r
        save()
        return (r, true)
    }

    private func syncDelete(id: String) throws -> RemReminderDTO {
        lock.lock(); defer { lock.unlock() }
        let i = try index(id)
        let r = state.reminders.remove(at: i)
        save()
        return r
    }

    private func syncCreateList(name: String, color: String?) throws -> RemListDTO {
        lock.lock(); defer { lock.unlock() }
        let l = RemListDTO(id: "FAKE-LIST-\(state.lists.count + 1)-\(name.uppercased().filter { $0.isLetter || $0.isNumber })", name: name, color: color, isDefault: false, allowsModification: true, source: "Fake")
        state.lists.append(l)
        save()
        return l
    }
}

// MARK: - EventKit store

func remHex(_ c: CGColor?) -> String? {
    guard let c, let space = CGColorSpace(name: CGColorSpace.sRGB),
          let conv = c.converted(to: space, intent: .defaultIntent, options: nil),
          let k = conv.components, k.count >= 3 else { return nil }
    func b(_ v: CGFloat) -> Int { max(0, min(255, Int((v * 255).rounded()))) }
    return String(format: "#%02X%02X%02X", b(k[0]), b(k[1]), b(k[2]))
}

func remColor(_ hex: String) throws -> CGColor {
    var s = hex; if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6, let v = Int(s, radix: 16) else { throw HelperError.invalid("color must look like #RRGGBB") }
    return CGColor(srgbRed: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
}

func remDTO(_ r: EKReminder, defaultListId: String?) -> RemReminderDTO {
    var due: String? = nil
    var hasTime = false
    if var c = r.dueDateComponents {
        hasTime = c.hour != nil
        if hasTime {
            if c.calendar == nil { c.calendar = Calendar.current }
            if let d = c.date { due = remFormat(d, hasTime: true) }
        } else if let y = c.year, let m = c.month, let d = c.day {
            due = String(format: "%04d-%02d-%02d", y, m, d)
        }
    }
    let alarms: [RemAlarmDTO] = (r.alarms ?? []).compactMap { a in
        if let d = a.absoluteDate { return RemAlarmDTO(at: remFormat(d, hasTime: true), minutesBefore: nil) }
        if a.proximity == .none { return RemAlarmDTO(at: nil, minutesBefore: Int((-a.relativeOffset / 60).rounded())) }
        return nil
    }
    var rec: RemRecurrenceDTO? = nil
    if let rule = r.recurrenceRules?.first {
        let f: String
        switch rule.frequency { case .daily: f = "daily"; case .weekly: f = "weekly"; case .monthly: f = "monthly"; case .yearly: f = "yearly"; @unknown default: f = "daily" }
        rec = RemRecurrenceDTO(frequency: f, interval: rule.interval,
                               count: (rule.recurrenceEnd?.occurrenceCount).flatMap { $0 > 0 ? $0 : nil },
                               until: rule.recurrenceEnd?.endDate.map { remFormat($0, hasTime: false) })
    }
    return RemReminderDTO(id: r.calendarItemIdentifier, externalId: r.calendarItemExternalIdentifier, listId: r.calendar.calendarIdentifier, listName: r.calendar.title,
                          title: r.title ?? "", notes: r.notes, completed: r.isCompleted, completionDate: r.completionDate.map { remFormat($0, hasTime: true) },
                          due: due, dueHasTime: hasTime, priority: remPriorityLabel(r.priority), priorityValue: r.priority,
                          url: r.url?.absoluteString, alarms: alarms, recurrence: rec,
                          created: r.creationDate.map { remFormat($0, hasTime: true) }, modified: r.lastModifiedDate.map { remFormat($0, hasTime: true) })
}

final class RemOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false
    private var action: (() -> Void)?
    private var cleanup: (() -> Void)?
    func setAction(_ a: @escaping () -> Void, cleanup c: @escaping () -> Void) { lock.lock(); action = a; cleanup = c; lock.unlock() }
    func fire() {
        lock.lock()
        if fired { lock.unlock(); return }
        fired = true
        let a = action, c = cleanup
        lock.unlock()
        c?(); a?()
    }
}

final class EventKitRemindersStore: RemindersStore, @unchecked Sendable {
    private let store = EKEventStore()

    private func calendars() -> [EKCalendar] { store.calendars(for: .reminder) }

    func settle(timeoutMs: Int) async {
        store.refreshSourcesIfNecessary()
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let once = RemOnce()
            let token = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: nil) { _ in once.fire() }
            once.setAction({ cont.resume() }, cleanup: { NotificationCenter.default.removeObserver(token) })
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) { once.fire() }
        }
    }

    func lists() async throws -> [RemListDTO] {
        let def = store.defaultCalendarForNewReminders()?.calendarIdentifier
        return calendars().map { remListDTO($0, def) }
    }

    private func remListDTO(_ c: EKCalendar, _ def: String?) -> RemListDTO {
        RemListDTO(id: c.calendarIdentifier, name: c.title, color: remHex(c.cgColor), isDefault: c.calendarIdentifier == def,
                   allowsModification: c.allowsContentModifications, source: c.source?.title)
    }

    func allReminders() async throws -> [RemReminderDTO] {
        let cals = calendars()
        if cals.isEmpty { return [] }
        let pred = store.predicateForReminders(in: cals)
        let def = store.defaultCalendarForNewReminders()?.calendarIdentifier
        return await withCheckedContinuation { (cont: CheckedContinuation<[RemReminderDTO], Never>) in
            store.fetchReminders(matching: pred) { rems in
                cont.resume(returning: (rems ?? []).map { remDTO($0, defaultListId: def) })
            }
        }
    }

    private func find(_ id: String) throws -> EKReminder {
        if let r = store.calendarItem(withIdentifier: id) as? EKReminder { return r }
        if let r = store.calendarItems(withExternalIdentifier: id).compactMap({ $0 as? EKReminder }).first { return r }
        throw HelperError.notFound("No reminder with id \"\(id)\"")
    }

    func get(id: String) async throws -> RemReminderDTO { remDTO(try find(id), defaultListId: nil) }

    private func resolveCalendar(_ ref: String) throws -> EKCalendar {
        let dtos = calendars().map { remListDTO($0, nil) }
        let found = try remResolveLists(ref, dtos)
        guard found.count == 1, let cal = calendars().first(where: { $0.calendarIdentifier == found[0].id }) else {
            throw HelperError.invalid("List name \"\(ref)\" is ambiguous; use the list id")
        }
        return cal
    }

    private func apply(_ p: RemPatch, to r: EKReminder) throws {
        if let t = p.title { r.title = t }
        switch p.notes { case .unset: break; case .clear: r.notes = nil; case .value(let v): r.notes = v }
        if let l = p.list { r.calendar = try resolveCalendar(l) }
        switch p.due {
        case .unset: break
        case .clear: r.dueDateComponents = nil
        case .value(let v):
            let d = try remParseDue(v)
            let cal = remGregorian()
            var dc = cal.dateComponents(d.hasTime ? [.year, .month, .day, .hour, .minute, .second] : [.year, .month, .day], from: d.date)
            dc.calendar = cal
            r.dueDateComponents = dc
        }
        if let pr = p.priority { r.priority = try remPriorityValue(pr) }
        switch p.url { case .unset: break; case .clear: r.url = nil; case .value(let v): r.url = URL(string: v) }
        switch p.alarms {
        case .unset: break
        case .clear: (r.alarms ?? []).forEach { r.removeAlarm($0) }
        case .value(let list):
            (r.alarms ?? []).forEach { r.removeAlarm($0) }
            try remAlarmsNeedDue(list, due: r.dueDateComponents == nil ? nil : "set")
            for a in list {
                if let at = a.at { r.addAlarm(EKAlarm(absoluteDate: try remParseDue(at).date)) }
                else if let m = a.minutesBefore { r.addAlarm(EKAlarm(relativeOffset: -TimeInterval(m) * 60)) }
            }
        }
        switch p.recurrence {
        case .unset: break
        case .clear: (r.recurrenceRules ?? []).forEach { r.removeRecurrenceRule($0) }
        case .value(let ri):
            guard r.dueDateComponents != nil else { throw HelperError.invalid("A recurring reminder needs a due date") }
            (r.recurrenceRules ?? []).forEach { r.removeRecurrenceRule($0) }
            let freq: EKRecurrenceFrequency
            switch ri.frequency { case "daily": freq = .daily; case "weekly": freq = .weekly; case "monthly": freq = .monthly; default: freq = .yearly }
            var end: EKRecurrenceEnd? = nil
            if let c = ri.count { end = EKRecurrenceEnd(occurrenceCount: c) }
            else if let u = ri.until { end = EKRecurrenceEnd(end: try remParseDue(u).date) }
            r.addRecurrenceRule(EKRecurrenceRule(recurrenceWith: freq, interval: ri.interval ?? 1, end: end))
        }
    }

    func create(_ patch: RemPatch) async throws -> RemReminderDTO {
        guard let title = patch.title else { throw HelperError.invalid("title is required") }
        let r = EKReminder(eventStore: store)
        r.title = title
        if let l = patch.list { r.calendar = try resolveCalendar(l) }
        else if let d = store.defaultCalendarForNewReminders() { r.calendar = d }
        else { throw HelperError.invalid("No default Reminders list is configured. Pass \"list\".") }
        guard r.calendar.allowsContentModifications else { throw HelperError.invalid("The list \"\(r.calendar.title)\" is read-only") }
        try apply(patch, to: r)
        try store.save(r, commit: true)
        return remDTO(r, defaultListId: nil)
    }

    func update(id: String, _ patch: RemPatch) async throws -> RemReminderDTO {
        let r = try find(id)
        try apply(patch, to: r)
        try store.save(r, commit: true)
        return remDTO(r, defaultListId: nil)
    }

    func setCompleted(id: String, completed: Bool) async throws -> (RemReminderDTO, Bool) {
        let r = try find(id)
        if r.isCompleted == completed { return (remDTO(r, defaultListId: nil), false) }
        r.isCompleted = completed
        try store.save(r, commit: true)
        return (remDTO(r, defaultListId: nil), true)
    }

    func delete(id: String) async throws -> RemReminderDTO {
        let r = try find(id)
        let dto = remDTO(r, defaultListId: nil)
        try store.remove(r, commit: true)
        return dto
    }

    func createList(name: String, color: String?) async throws -> RemListDTO {
        let c = EKCalendar(for: .reminder, eventStore: store)
        c.title = name
        if let col = color { c.cgColor = try remColor(col) }
        guard let src = store.defaultCalendarForNewReminders()?.source ?? store.sources.first(where: { $0.sourceType == .local }) ?? store.sources.first else {
            throw HelperError.invalid("No account available to hold a new list")
        }
        c.source = src
        try store.saveCalendar(c, commit: true)
        return remListDTO(c, nil)
    }
}

// MARK: - Authorization

func remIsFake() -> Bool { ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE"] == "1" }

/// Passive: never prompts. Raw values: 0 notDetermined, 1 restricted, 2 denied, 3 fullAccess (authorized before macOS 14), 4 writeOnly.
func remAuthStatus() -> String {
    if remIsFake() { return ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_AUTH"] ?? "fullAccess" }
    switch EKEventStore.authorizationStatus(for: .reminder).rawValue {
    case 0: return "notDetermined"
    case 1: return "restricted"
    case 2: return "denied"
    case 3: return "fullAccess"
    case 4: return "writeOnly"
    default: return "unknown"
    }
}

func remRequestAccess() async throws -> RemAuth {
    if remIsFake() { return RemAuth(status: remAuthStatus(), granted: remAuthStatus() == "fullAccess", backend: "fake") }
    let store = EKEventStore()
    if #available(macOS 14.0, *) { _ = try await store.requestFullAccessToReminders() }
    else { _ = try await store.requestAccess(to: .reminder) }
    let s = remAuthStatus()
    return RemAuth(status: s, granted: s == "fullAccess", backend: "eventkit")
}

func remMakeStore() throws -> any RemindersStore {
    let st = remAuthStatus()
    guard st == "fullAccess" else {
        throw HelperError.permission("Reminders access is \"\(st)\" for the app that launched the helper")
    }
    return remIsFake() ? FakeRemindersStore() : EventKitRemindersStore()
}

// MARK: - Watchdog

final class RemGate: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if claimed { return false }; claimed = true; return true }
}

func remTimeoutMs() -> Int {
    if let s = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_TIMEOUT_MS"], let v = Int(s), v > 0 { return v }
    return 20_000
}

func remWithDeadline(ms: Int, _ op: @Sendable () async throws -> RemBox) async throws -> RemBox {
    let gate = RemGate()
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(ms)) {
        if gate.claim() {
            emit(FailEnvelope(error: ErrorBody(code: "internal", message: "Reminders operation timed out after \(ms) ms")))
            exit(0)
        }
    }
    do {
        let r = try await op()
        if !gate.claim() { try await Task.sleep(nanoseconds: 5_000_000_000) }
        return r
    } catch {
        if !gate.claim() { try await Task.sleep(nanoseconds: 5_000_000_000) }
        throw error
    }
}

// MARK: - Dispatch

func remRetryIfEmpty<T>(_ read: () async throws -> [T], _ store: any RemindersStore) async throws -> [T] {
    let first = try await read()
    if !first.isEmpty { return first }
    FileHandle.standardError.write(Data("reminders: first read was empty, waiting for the store to load and retrying once\n".utf8))
    await store.settle(timeoutMs: 1500)
    return try await read()
}

func remRequireText(_ s: String?, _ field: String) throws -> String {
    guard let s, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw HelperError.invalid("\(field) is required") }
    return s
}

func remDispatch(_ cmd: String, _ payload: Data) async throws -> RemBox {
    if remIsFake(), let s = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_DELAY_MS"], let ms = UInt64(s) {
        try await Task.sleep(nanoseconds: ms * 1_000_000)
    }
    let store = try remMakeStore()
    switch cmd {
    case "reminders.lists":
        let l = try await remRetryIfEmpty({ try await store.lists() }, store)
        return RemBox(RemLists(lists: l, count: l.count))
    case "reminders.list":
        let f = try JSON.decode(RemListFilter.self, from: payload)
        let limit = min(max(f.limit ?? 50, 1), 200), offset = max(f.offset ?? 0, 0)
        let lists = try await store.lists()
        let all = try await remRetryIfEmpty({ try await store.allReminders() }, store)
        let filtered = try remApplyFilter(all, f, lists: lists)
        let page = Array(filtered.dropFirst(offset).prefix(limit))
        return RemBox(RemListPage(reminders: page, total: filtered.count, count: page.count, limit: limit, offset: offset, hasMore: offset + page.count < filtered.count))
    case "reminders.get":
        let (id, _) = try remParsePatch(payload, requireId: true)
        return RemBox(RemOne(reminder: try await store.get(id: id!)))
    case "reminders.create":
        let (_, p) = try remParsePatch(payload, requireId: false)
        _ = try remRequireText(p.title, "title")
        if case .value = p.recurrence, !p.due.isSet { throw HelperError.invalid("A recurring reminder needs a due date") }
        if case .value(let a) = p.alarms { var dueStr: String? = nil; if case .value(let d) = p.due { dueStr = d }; try remAlarmsNeedDue(a, due: dueStr) }
        return RemBox(RemOne(reminder: try await store.create(p)))
    case "reminders.update":
        let (id, p) = try remParsePatch(payload, requireId: true)
        return RemBox(RemOne(reminder: try await store.update(id: id!, p)))
    case "reminders.complete":
        let (id, _) = try remParsePatch(payload, requireId: true)
        let obj = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
        let completed = (obj?["completed"] as? Bool) ?? true
        let (r, changed) = try await store.setCompleted(id: id!, completed: completed)
        return RemBox(RemCompleteResult(reminder: r, changed: changed))
    case "reminders.delete":
        let (id, _) = try remParsePatch(payload, requireId: true)
        let r = try await store.delete(id: id!)
        return RemBox(RemDeleted(deleted: true, id: r.id, title: r.title))
    case "reminders.createList":
        guard let obj = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] else { throw HelperError.invalid("Payload must be a JSON object") }
        let name = try remRequireText(obj["name"] as? String, "name")
        return RemBox(RemOneList(list: try await store.createList(name: name, color: obj["color"] as? String)))
    default:
        throw HelperError.invalid("Unknown reminders command: \(cmd)")
    }
}

func handleReminders(_ cmd: String, _ payload: Data) async throws -> any Encodable {
    switch cmd {
    case "reminders.authStatus":
        let s = remAuthStatus()
        return RemAuth(status: s, granted: s == "fullAccess", backend: remIsFake() ? "fake" : "eventkit")
    case "reminders.requestAccess":
        return try await remWithDeadline(ms: 150_000) { RemBox(try await remRequestAccess()) }
    case "reminders.selfTest":
        guard remIsFake() else { throw HelperError.invalid("reminders.selfTest runs only with APPLE_MCP_HELPER_FAKE=1") }
        return remSelfTest()
    default:
        return try await remWithDeadline(ms: remTimeoutMs()) { try await remDispatch(cmd, payload) }
    }
}

// MARK: - Self test (serialisation, dates, filters) exposed as `reminders.selfTest` in fake mode

func remSelfTest() -> RemSelfTest {
    var out: [RemSelfTestResult] = []
    func check(_ name: String, _ body: () throws -> Bool) {
        do { out.append(RemSelfTestResult(name: name, pass: try body(), detail: nil)) }
        catch { out.append(RemSelfTestResult(name: name, pass: false, detail: "\(error)")) }
    }
    check("dto round trip") {
        let seed = FakeRemindersStore.seed()
        let data = try JSONEncoder().encode(seed)
        return try JSONDecoder().decode(RemFakeState.self, from: data).reminders == seed.reminders
    }
    check("envelope encodes sorted keys without stray output") {
        let d = try JSON.encoder().encode(OkEnvelope(data: AnyEncodable(RemAuth(status: "fullAccess", granted: true, backend: "fake"))))
        return String(data: d, encoding: .utf8) == "{\"data\":{\"backend\":\"fake\",\"granted\":true,\"status\":\"fullAccess\"},\"ok\":true}"
    }
    check("date-only due stays date-only") { let d = try remParseDue("2030-03-04"); return !d.hasTime && remFormat(d.date, hasTime: false) == "2030-03-04" }
    check("impossible date is rejected") { do { _ = try remParseDue("2030-02-31"); return false } catch { return true } }
    check("datetime with offset keeps the instant") {
        let a = try remParseDue("2030-01-15T10:00:00+01:00"), b = try remParseDue("2030-01-15T09:00:00Z")
        return a.hasTime && a.date == b.date
    }
    check("priority mapping") { remPriorityLabel(1) == "high" && remPriorityLabel(5) == "medium" && remPriorityLabel(9) == "low" && remPriorityLabel(0) == "none" }
    check("filter: open sorted by due, undated last") {
        let seed = FakeRemindersStore.seed()
        let items = try remApplyFilter(seed.reminders, RemListFilter(), lists: seed.lists)
        return items.first?.title == "Send invoice" && items.last?.due == nil && !items.contains(where: { $0.completed })
    }
    check("filter: text and priority") {
        let seed = FakeRemindersStore.seed()
        var f = RemListFilter(); f.text = "MILK"; f.priority = "high"
        return try remApplyFilter(seed.reminders, f, lists: seed.lists).map { $0.title } == ["Buy milk"]
    }
    return RemSelfTest(results: out, allPass: out.allSatisfy { $0.pass })
}
