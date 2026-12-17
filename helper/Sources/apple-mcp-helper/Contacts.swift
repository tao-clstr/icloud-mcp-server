// Contacts handlers. Commands routed here by prefix "contacts.*":
//   contacts.authStatus     passive authorization status (never prompts)
//   contacts.requestAccess  explicit permission request (only for the documented CLI gesture, never from an MCP tool)
//   contacts.search / contacts.get / contacts.listGroups / contacts.groupMembers
//   contacts.create / contacts.update / contacts.addToGroup
//   contacts.photo / contacts.setPhoto   (ContactsPhoto.swift)
// There is deliberately no delete command.
//
// Two stores implement `ContactsStore`: the real Contacts.framework one, and an in-memory synthetic one used when
// APPLE_MCP_HELPER_FAKE=1 (tests, CI). Fake-mode knobs (all optional):
//   APPLE_MCP_HELPER_FAKE_STATE=<file>        persist fake mutations between invocations
//   APPLE_MCP_HELPER_FAKE_AUTH=<status>       simulate an authorization status (default "authorized")
//   APPLE_MCP_HELPER_FAKE_DELAY_MS=<n>        sleep inside fake operations (timeout tests)
//   APPLE_MCP_HELPER_CONTACTS_TIMEOUT_MS=<n>  watchdog deadline (default 25000)
// The "note" field is never read nor written: it needs the restricted com.apple.developer.contacts.notes entitlement.
import Contacts
import Foundation

// MARK: - Output models

struct ContainerRef: Codable, Sendable { var id: String; var name: String; var type: String }
struct PhoneEntry: Codable, Sendable { var label: String?; var value: String; var normalized: String }
struct EmailEntry: Codable, Sendable { var label: String?; var value: String }
struct UrlEntry: Codable, Sendable { var label: String?; var value: String }
struct AddressEntry: Codable, Sendable {
    var label: String?
    var street: String?
    var city: String?
    var state: String?
    var postalCode: String?
    var country: String?
    var isoCountryCode: String?
    var formatted: String
}
struct SocialEntry: Codable, Sendable { var service: String?; var username: String?; var url: String? }

/// Full contact. Field names follow the shared Contact shape (id, uid, fullName, givenName, familyName, org,
/// emails, phones, addresses, birthday); the richer *Entries / urls / socialProfiles fields are additions.
struct ContactRecord: Codable, Sendable {
    var id: String
    var uid: String
    var fullName: String
    var namePrefix: String?
    var givenName: String?
    var middleName: String?
    var familyName: String?
    var nameSuffix: String?
    var nickname: String?
    var org: String?
    var department: String?
    var jobTitle: String?
    var emails: [String]
    var phones: [String]
    var addresses: [String]
    var emailEntries: [EmailEntry]
    var phoneEntries: [PhoneEntry]
    var addressEntries: [AddressEntry]
    var urls: [UrlEntry]
    var socialProfiles: [SocialEntry]
    var birthday: String?
    var hasPhoto: Bool
    var notesAvailable: Bool
    var container: ContainerRef?
}

struct GroupRecord: Codable, Sendable {
    var id: String
    var name: String
    var memberCount: Int
    var container: ContainerRef?
}

// MARK: - Input models

struct LabeledIn: Decodable, Sendable { var label: String?; var value: String }
struct AddressIn: Decodable, Sendable {
    var label: String?
    var street: String?
    var city: String?
    var state: String?
    var postalCode: String?
    var country: String?
    var isoCountryCode: String?
}
struct SocialIn: Decodable, Sendable { var service: String; var username: String; var url: String? }

/// Create/update payload. On update, a nil field is left unchanged; "" clears a scalar; a list replaces the stored list.
struct ContactInput: Decodable, Sendable {
    var id: String?
    var containerId: String?
    var namePrefix: String?
    var givenName: String?
    var middleName: String?
    var familyName: String?
    var nameSuffix: String?
    var nickname: String?
    var org: String?
    var department: String?
    var jobTitle: String?
    var emails: [String]?
    var phones: [String]?
    var emailEntries: [LabeledIn]?
    var phoneEntries: [LabeledIn]?
    var addressEntries: [AddressIn]?
    var urls: [LabeledIn]?
    var socialProfiles: [SocialIn]?
    var birthday: String?
    var note: String?

    var resolvedEmails: [LabeledIn]? { emailEntries ?? emails?.map { LabeledIn(label: nil, value: $0) } }
    var resolvedPhones: [LabeledIn]? { phoneEntries ?? phones?.map { LabeledIn(label: nil, value: $0) } }
}

struct SearchSpec: Sendable {
    var query: String?
    var name: String?
    var email: String?
    var phone: String?
    var organization: String?
}

// MARK: - Pure helpers (shared by both stores, mirrored in TypeScript for tests)

func foldText(_ s: String) -> String {
    s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
}

/// Digits only, a leading "+" is kept. "+1 (555) 0100" -> "+15550100".
func normalizePhone(_ raw: String) -> String {
    let digits = raw.filter { $0.isASCII && $0.isNumber }
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    return (trimmed.hasPrefix("+") ? "+" : "") + digits
}

private func comparableDigits(_ raw: String) -> String {
    var d = raw.filter { $0.isASCII && $0.isNumber }
    while d.hasPrefix("0") { d.removeFirst() }
    return d
}

/// Two numbers match when one is a suffix of the other (country code / trunk prefix tolerant), at least 4 digits.
func phonesMatch(_ a: String, _ b: String) -> Bool {
    let x = comparableDigits(a)
    let y = comparableDigits(b)
    guard x.count >= 4, y.count >= 4 else { return false }
    return x.hasSuffix(y) || y.hasSuffix(x)
}

private let labelTable: [(canonical: String, cn: String)] = [
    ("home", CNLabelHome), ("work", CNLabelWork), ("other", CNLabelOther),
    ("mobile", CNLabelPhoneNumberMobile), ("iPhone", CNLabelPhoneNumberiPhone), ("main", CNLabelPhoneNumberMain),
    ("homeFax", CNLabelPhoneNumberHomeFax), ("workFax", CNLabelPhoneNumberWorkFax),
    ("otherFax", CNLabelPhoneNumberOtherFax), ("pager", CNLabelPhoneNumberPager),
    ("homepage", CNLabelURLAddressHomePage),
]

/// User-facing label -> canonical (known names are case-insensitive), custom labels unchanged. Empty -> nil.
func canonicalLabel(_ raw: String?) -> String? {
    guard let r = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !r.isEmpty else { return nil }
    var inner = r
    if r.hasPrefix("_$!<") && r.hasSuffix(">!$_") { inner = String(r.dropFirst(4).dropLast(4)) }
    if let hit = labelTable.first(where: { $0.canonical.lowercased() == inner.lowercased() }) { return hit.canonical }
    return inner
}

func cnLabel(_ canonical: String?) -> String? {
    guard let c = canonicalLabel(canonical) else { return nil }
    return labelTable.first(where: { $0.canonical == c })?.cn ?? c
}

struct BirthdayParts { var year: Int?; var month: Int; var day: Int }

/// "YYYY-MM-DD" or "--MM-DD" (no year).
func parseBirthday(_ s: String) throws -> BirthdayParts {
    let parts = s.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
    var year: Int?
    var m: Int?
    var d: Int?
    if s.hasPrefix("--"), parts.count == 4 { m = Int(parts[2]); d = Int(parts[3]) }
    else if parts.count == 3 { year = Int(parts[0]); m = Int(parts[1]); d = Int(parts[2]) }
    guard let month = m, let day = d, (1...12).contains(month), (1...31).contains(day), year == nil ? s.hasPrefix("--") : (1...9999).contains(year!) else {
        throw HelperError.invalid("birthday must be YYYY-MM-DD or --MM-DD, got \"\(s)\"")
    }
    return BirthdayParts(year: year, month: month, day: day)
}

func formatBirthday(_ p: BirthdayParts) -> String {
    if let y = p.year { return String(format: "%04d-%02d-%02d", y, p.month, p.day) }
    return String(format: "--%02d-%02d", p.month, p.day)
}

private func clean(_ s: String?) -> String? {
    guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
    return t
}

func joinedName(_ r: ContactRecord) -> String {
    let n = [r.namePrefix, r.givenName, r.middleName, r.familyName, r.nameSuffix].compactMap { $0 }.joined(separator: " ")
    if !n.isEmpty { return n }
    return r.org ?? r.nickname ?? "(No name)"
}

func formatAddress(_ a: AddressEntry) -> String {
    let cityLine = [a.city, a.state, a.postalCode].compactMap { $0 }.joined(separator: " ")
    return [a.street, cityLine.isEmpty ? nil : cityLine, a.country].compactMap { $0 }.joined(separator: ", ")
}

/// Rebuild the derived flat fields (emails/phones/addresses/fullName/uid) from the entries.
func finalize(_ r: inout ContactRecord) {
    r.uid = r.id
    r.emails = r.emailEntries.map(\.value)
    r.phones = r.phoneEntries.map(\.value)
    r.addresses = r.addressEntries.map(\.formatted)
    r.fullName = joinedName(r)
    r.notesAvailable = false
}

func recordMatches(_ r: ContactRecord, _ s: SearchSpec) -> Bool {
    func nameOK(_ q: String) -> Bool {
        let hay = foldText([r.fullName, r.nickname ?? ""].joined(separator: " "))
        let tokens = foldText(q).split(whereSeparator: { $0.isWhitespace })
        return !tokens.isEmpty && tokens.allSatisfy { hay.contains($0) }
    }
    func emailOK(_ q: String) -> Bool { let f = foldText(q); return r.emails.contains { foldText($0).contains(f) } }
    func phoneOK(_ q: String) -> Bool { r.phones.contains { phonesMatch($0, q) } }
    func orgOK(_ q: String) -> Bool { foldText(r.org ?? "").contains(foldText(q)) }

    if let q = clean(s.query) {
        let digitCount = q.filter { $0.isASCII && $0.isNumber }.count
        let phoneLike = digitCount >= 4 && Double(digitCount) >= Double(q.filter { !$0.isWhitespace }.count) * 0.6
        if !(nameOK(q) || emailOK(q) || orgOK(q) || (phoneLike && phoneOK(q))) { return false }
    }
    if let q = clean(s.name), !nameOK(q) { return false }
    if let q = clean(s.email), !emailOK(q) { return false }
    if let q = clean(s.phone), !phoneOK(q) { return false }
    if let q = clean(s.organization), !orgOK(q) { return false }
    return true
}

func sortRecords(_ a: [ContactRecord]) -> [ContactRecord] {
    a.sorted {
        let l = foldText($0.fullName), r = foldText($1.fullName)
        if l != r { return l < r }
        return ($0.container?.name ?? "") < ($1.container?.name ?? "")
    }
}

func validateInput(_ i: ContactInput, creating: Bool) throws {
    if let n = i.note, !n.isEmpty {
        throw HelperError.invalid("The note field is not writable: Apple restricts it behind the com.apple.developer.contacts.notes entitlement.")
    }
    if let b = clean(i.birthday) { _ = try parseBirthday(b) }
    if creating {
        let any = [i.givenName, i.familyName, i.middleName, i.org, i.nickname].contains { clean($0) != nil }
        if !any { throw HelperError.invalid("A contact needs at least a givenName, familyName, nickname or org.") }
    }
}

// MARK: - Store protocol

protocol ContactsStore: Sendable {
    var backendName: String { get }
    func authStatus() -> String
    func requestAccess() async throws -> Bool
    func search(_ spec: SearchSpec) throws -> [ContactRecord]
    func get(id: String) throws -> ContactRecord
    func groups() throws -> [GroupRecord]
    func members(groupId: String) throws -> (GroupRecord, [ContactRecord])
    func create(_ input: ContactInput) throws -> ContactRecord
    func update(_ input: ContactInput) throws -> ContactRecord
    /// Returns false when the contact was already a member (idempotent).
    func addToGroup(contactId: String, groupId: String) throws -> Bool
    /// Raw image bytes of a contact (thumbnail or full); throws not_found when the contact has no photo. See ContactsPhoto.swift.
    func photoData(id: String, full: Bool) throws -> (data: Data, source: String)
    /// Replace the contact photo with already validated image bytes. See ContactsPhoto.swift.
    func setPhotoData(id: String, data: Data) throws
}

// MARK: - Fake store (synthetic data only)

private struct FakeState: Codable {
    var contacts: [ContactRecord]
    var groups: [FakeGroup]
}
private struct FakeGroup: Codable { var id: String; var name: String; var containerId: String; var members: [String] }

final class FakeContactsStore: ContactsStore, @unchecked Sendable {
    let backendName = "fake"
    private let lock = NSLock()
    private var state: FakeState
    private let stateFile: String?
    private let containers: [String: ContainerRef] = [
        "fake-container-icloud": ContainerRef(id: "fake-container-icloud", name: "iCloud", type: "cardDAV"),
        "fake-container-local": ContainerRef(id: "fake-container-local", name: "On My Mac", type: "local"),
    ]

    init() {
        let env = ProcessInfo.processInfo.environment
        stateFile = env["APPLE_MCP_HELPER_FAKE_STATE"]
        if let f = stateFile, let data = FileManager.default.contents(atPath: f), let s = try? JSON.decoder().decode(FakeState.self, from: data) {
            state = s
        } else {
            state = FakeContactsStore.seed()
        }
    }

    private static func seed() -> FakeState {
        func rec(_ id: String, given: String?, family: String?, org: String? = nil, job: String? = nil, container: String,
                 phones: [(String?, String)] = [], emails: [(String?, String)] = [], addresses: [AddressEntry] = [],
                 urls: [UrlEntry] = [], social: [SocialEntry] = [], birthday: String? = nil, photo: Bool = false) -> ContactRecord {
            var r = ContactRecord(
                id: id, uid: id, fullName: "", namePrefix: nil, givenName: given, middleName: nil, familyName: family, nameSuffix: nil,
                nickname: nil, org: org, department: nil, jobTitle: job, emails: [], phones: [], addresses: [],
                emailEntries: emails.map { EmailEntry(label: $0.0, value: $0.1) },
                phoneEntries: phones.map { PhoneEntry(label: $0.0, value: $0.1, normalized: normalizePhone($0.1)) },
                addressEntries: addresses, urls: urls, socialProfiles: social, birthday: birthday, hasPhoto: photo,
                notesAvailable: false, container: nil)
            r.container = ContainerRef(id: container, name: container == "fake-container-icloud" ? "iCloud" : "On My Mac",
                                       type: container == "fake-container-icloud" ? "cardDAV" : "local")
            finalize(&r)
            return r
        }
        let work = AddressEntry(label: "work", street: "1 Example Street", city: "Sampletown", state: "CA", postalCode: "90001", country: "United States", isoCountryCode: "us", formatted: "")
        func addr(_ a: AddressEntry) -> AddressEntry { var b = a; b.formatted = formatAddress(a); return b }
        let contacts = [
            rec("fake-contact-001", given: "Alex", family: "Example", org: "Example Corp", job: "Engineer", container: "fake-container-icloud",
                phones: [("mobile", "+1 555 0100"), ("work", "(555) 0101")],
                emails: [("work", "alex@example.com"), ("home", "alex.home@example.org")],
                addresses: [addr(work)], urls: [UrlEntry(label: "homepage", value: "https://example.com/alex")],
                social: [SocialEntry(service: "Mastodon", username: "alex", url: "https://social.example/@alex")],
                birthday: "1990-04-12", photo: true),
            rec("fake-contact-002", given: "Alex", family: "Example", container: "fake-container-local",
                phones: [("mobile", "+1 (555) 0100")]),
            rec("fake-contact-003", given: "Sam", family: "Sample", container: "fake-container-icloud",
                phones: [("home", "555-0102")], birthday: "--07-04"),
            rec("fake-contact-004", given: "Jordan", family: "Placeholder", org: "Acme Example Ltd", container: "fake-container-icloud",
                emails: [("work", "jordan@acme.example")]),
            rec("fake-contact-005", given: nil, family: nil, org: "Demo Org", container: "fake-container-local"),
            rec("fake-contact-006", given: "Taylor", family: "Tést", org: "Example Corp", job: "Designer", container: "fake-container-icloud",
                phones: [("mobile", "+44 7700 900123"), ("work", "+1 555 0103"), ("other", "555 0104")],
                emails: [("work", "taylor@example.com"), ("home", "taylor@example.net"), ("other", "t@example.org")],
                addresses: [addr(work), addr(AddressEntry(label: "home", street: "2 Sample Road", city: "Demoville", state: nil, postalCode: "12345", country: "Canada", isoCountryCode: "ca", formatted: ""))],
                birthday: "1985-11-30", photo: true),
        ]
        let groups = [
            FakeGroup(id: "fake-group-family", name: "Family", containerId: "fake-container-icloud", members: ["fake-contact-001", "fake-contact-003"]),
            FakeGroup(id: "fake-group-colleagues", name: "Colleagues", containerId: "fake-container-icloud", members: ["fake-contact-004", "fake-contact-006"]),
            FakeGroup(id: "fake-group-local", name: "Local Group", containerId: "fake-container-local", members: ["fake-contact-002"]),
        ]
        return FakeState(contacts: contacts, groups: groups)
    }

    private func delay() {
        if let ms = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_DELAY_MS"], let n = Double(ms) { Thread.sleep(forTimeInterval: n / 1000) }
    }

    private func save() throws {
        guard let f = stateFile else { return }
        let data = try JSON.encoder().encode(state)
        try data.write(to: URL(fileURLWithPath: f), options: .atomic)
    }

    func authStatus() -> String { ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_AUTH"] ?? "authorized" }
    func requestAccess() async throws -> Bool { authStatus() == "authorized" }

    private func requireAccess() throws {
        let s = authStatus()
        if s != "authorized" && s != "limited" {
            throw HelperError.permission("Contacts access is not granted (status: \(s)).")
        }
    }

    func search(_ spec: SearchSpec) throws -> [ContactRecord] {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        return sortRecords(state.contacts.filter { recordMatches($0, spec) })
    }

    func get(id: String) throws -> ContactRecord {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        guard let c = state.contacts.first(where: { $0.id == id }) else { throw HelperError.notFound("No contact with id \(id)") }
        return c
    }

    private func groupRecord(_ g: FakeGroup) -> GroupRecord {
        GroupRecord(id: g.id, name: g.name, memberCount: g.members.count, container: containers[g.containerId])
    }

    func groups() throws -> [GroupRecord] {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        return state.groups.map(groupRecord).sorted { $0.name < $1.name }
    }

    func members(groupId: String) throws -> (GroupRecord, [ContactRecord]) {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        guard let g = state.groups.first(where: { $0.id == groupId }) else { throw HelperError.notFound("No group with id \(groupId)") }
        return (groupRecord(g), sortRecords(state.contacts.filter { g.members.contains($0.id) }))
    }

    private func apply(_ i: ContactInput, to r: inout ContactRecord) throws {
        func s(_ cur: String?, _ new: String?) -> String? { new == nil ? cur : clean(new) }
        r.namePrefix = s(r.namePrefix, i.namePrefix)
        r.givenName = s(r.givenName, i.givenName)
        r.middleName = s(r.middleName, i.middleName)
        r.familyName = s(r.familyName, i.familyName)
        r.nameSuffix = s(r.nameSuffix, i.nameSuffix)
        r.nickname = s(r.nickname, i.nickname)
        r.org = s(r.org, i.org)
        r.department = s(r.department, i.department)
        r.jobTitle = s(r.jobTitle, i.jobTitle)
        if let e = i.resolvedEmails { r.emailEntries = e.compactMap { v in clean(v.value).map { EmailEntry(label: canonicalLabel(v.label), value: $0) } } }
        if let p = i.resolvedPhones { r.phoneEntries = p.compactMap { v in clean(v.value).map { PhoneEntry(label: canonicalLabel(v.label), value: $0, normalized: normalizePhone($0)) } } }
        if let a = i.addressEntries {
            r.addressEntries = a.map {
                var e = AddressEntry(label: canonicalLabel($0.label), street: clean($0.street), city: clean($0.city), state: clean($0.state),
                                     postalCode: clean($0.postalCode), country: clean($0.country), isoCountryCode: clean($0.isoCountryCode)?.lowercased(), formatted: "")
                e.formatted = formatAddress(e)
                return e
            }
        }
        if let u = i.urls { r.urls = u.compactMap { v in clean(v.value).map { UrlEntry(label: canonicalLabel(v.label), value: $0) } } }
        if let sp = i.socialProfiles { r.socialProfiles = sp.map { SocialEntry(service: clean($0.service), username: clean($0.username), url: clean($0.url)) } }
        if let b = i.birthday { r.birthday = clean(b).map { formatBirthday(try! parseBirthday($0)) } }
        finalize(&r)
    }

    func create(_ input: ContactInput) throws -> ContactRecord {
        try requireAccess(); delay()
        try validateInput(input, creating: true)
        lock.lock(); defer { lock.unlock() }
        let cid = input.containerId ?? "fake-container-icloud"
        guard let container = containers[cid] else { throw HelperError.notFound("No container with id \(cid)") }
        let id = "fake-contact-\(UUID().uuidString.lowercased())"
        var r = ContactRecord(id: id, uid: id, fullName: "", namePrefix: nil, givenName: nil, middleName: nil, familyName: nil, nameSuffix: nil,
                              nickname: nil, org: nil, department: nil, jobTitle: nil, emails: [], phones: [], addresses: [], emailEntries: [],
                              phoneEntries: [], addressEntries: [], urls: [], socialProfiles: [], birthday: nil, hasPhoto: false,
                              notesAvailable: false, container: container)
        try apply(input, to: &r)
        state.contacts.append(r)
        try save()
        return r
    }

    func update(_ input: ContactInput) throws -> ContactRecord {
        try requireAccess(); delay()
        try validateInput(input, creating: false)
        guard let id = input.id else { throw HelperError.invalid("id is required") }
        lock.lock(); defer { lock.unlock() }
        guard let idx = state.contacts.firstIndex(where: { $0.id == id }) else { throw HelperError.notFound("No contact with id \(id)") }
        var r = state.contacts[idx]
        try apply(input, to: &r)
        state.contacts[idx] = r
        try save()
        return r
    }

    /// Photo support for the fake store (used by ContactsPhoto.swift).
    func fakePhotoState(id: String) throws -> Bool {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        guard let c = state.contacts.first(where: { $0.id == id }) else { throw HelperError.notFound("No contact with id \(id)") }
        return c.hasPhoto
    }

    func fakeMarkPhoto(id: String) throws {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        guard let idx = state.contacts.firstIndex(where: { $0.id == id }) else { throw HelperError.notFound("No contact with id \(id)") }
        state.contacts[idx].hasPhoto = true
        try save()
    }

    func addToGroup(contactId: String, groupId: String) throws -> Bool {
        try requireAccess(); delay()
        lock.lock(); defer { lock.unlock() }
        guard let c = state.contacts.first(where: { $0.id == contactId }) else { throw HelperError.notFound("No contact with id \(contactId)") }
        guard let gi = state.groups.firstIndex(where: { $0.id == groupId }) else { throw HelperError.notFound("No group with id \(groupId)") }
        if c.container?.id != state.groups[gi].containerId {
            throw HelperError.invalid("The contact and the group belong to different accounts; a contact can only join groups of its own account.")
        }
        if state.groups[gi].members.contains(contactId) { return false }
        state.groups[gi].members.append(contactId)
        try save()
        return true
    }
}

// MARK: - Real store (Contacts.framework)

final class RealContactsStore: ContactsStore, @unchecked Sendable {
    let backendName = "contacts-framework"
    let store = CNContactStore()

    /// Explicit keysToFetch: touching an unfetched property raises CNPropertyNotFetchedException.
    /// CNContactNoteKey is intentionally absent (restricted entitlement).
    private func keys() -> [CNKeyDescriptor] {
        let plain: [String] = [
            CNContactIdentifierKey, CNContactNamePrefixKey, CNContactGivenNameKey, CNContactMiddleNameKey, CNContactFamilyNameKey,
            CNContactNameSuffixKey, CNContactNicknameKey, CNContactOrganizationNameKey, CNContactDepartmentNameKey, CNContactJobTitleKey,
            CNContactPhoneNumbersKey, CNContactEmailAddressesKey, CNContactPostalAddressesKey, CNContactUrlAddressesKey,
            CNContactSocialProfilesKey, CNContactBirthdayKey, CNContactImageDataAvailableKey,
        ]
        return plain.map { $0 as CNKeyDescriptor } + [CNContactFormatter.descriptorForRequiredKeys(for: .fullName)]
    }

    func authStatus() -> String {
        switch CNContactStore.authorizationStatus(for: .contacts).rawValue {
        case 0: return "notDetermined"
        case 1: return "restricted"
        case 2: return "denied"
        case 3: return "authorized"
        case 4: return "limited"
        default: return "unknown"
        }
    }

    func requestAccess() async throws -> Bool {
        try await store.requestAccess(for: .contacts)
    }

    func requireAccess() throws {
        let s = authStatus()
        if s != "authorized" && s != "limited" {
            throw HelperError.permission("Contacts access is not granted (status: \(s)).")
        }
    }

    func mapError(_ e: Error) -> Error {
        if e is HelperError { return e }
        let ns = e as NSError
        if ns.domain == CNErrorDomain, let code = CNError.Code(rawValue: ns.code) {
            switch code {
            case .authorizationDenied: return HelperError.permission("Contacts access was denied by macOS.")
            case .recordDoesNotExist: return HelperError.notFound(ns.localizedDescription)
            case .validationMultipleErrors, .validationTypeMismatch, .recordNotWritable, .policyViolation:
                return HelperError.invalid(ns.localizedDescription)
            default: break
            }
        }
        return HelperError(code: .internal_error, message: ns.localizedDescription)
    }

    private func fetch(_ predicate: NSPredicate?) throws -> [CNContact] {
        let req = CNContactFetchRequest(keysToFetch: keys())
        req.predicate = predicate
        req.unifyResults = false  // keep one record per account so duplicates stay visible
        var out: [CNContact] = []
        try store.enumerateContacts(with: req) { c, _ in out.append(c) }
        return out
    }

    private func containerRef(_ c: CNContainer) -> ContainerRef {
        let t: String
        switch c.type {
        case .local: t = "local"
        case .exchange: t = "exchange"
        case .cardDAV: t = "cardDAV"
        default: t = "unassigned"
        }
        return ContainerRef(id: c.identifier, name: c.name, type: t)
    }

    private func containerOf(contact id: String) -> ContainerRef? {
        (try? store.containers(matching: CNContainer.predicateForContainerOfContact(withIdentifier: id)))?.first.map(containerRef)
    }

    private func record(_ c: CNContact) -> ContactRecord {
        let fmt = CNContactFormatter.string(from: c, style: .fullName)
        let phones = c.phoneNumbers.map { PhoneEntry(label: canonicalLabel($0.label), value: $0.value.stringValue, normalized: normalizePhone($0.value.stringValue)) }
        let emails = c.emailAddresses.map { EmailEntry(label: canonicalLabel($0.label), value: $0.value as String) }
        let addrs = c.postalAddresses.map { l -> AddressEntry in
            let a = l.value
            var e = AddressEntry(label: canonicalLabel(l.label), street: clean(a.street), city: clean(a.city), state: clean(a.state),
                                 postalCode: clean(a.postalCode), country: clean(a.country), isoCountryCode: clean(a.isoCountryCode), formatted: "")
            let f = CNPostalAddressFormatter.string(from: a, style: .mailingAddress).replacingOccurrences(of: "\n", with: ", ")
            e.formatted = f.isEmpty ? formatAddress(e) : f
            return e
        }
        var bday: String?
        if let b = c.birthday, let m = b.month, let d = b.day {
            bday = formatBirthday(BirthdayParts(year: b.year, month: m, day: d))
        }
        var r = ContactRecord(
            id: c.identifier, uid: c.identifier, fullName: fmt ?? "", namePrefix: clean(c.namePrefix), givenName: clean(c.givenName),
            middleName: clean(c.middleName), familyName: clean(c.familyName), nameSuffix: clean(c.nameSuffix), nickname: clean(c.nickname),
            org: clean(c.organizationName), department: clean(c.departmentName), jobTitle: clean(c.jobTitle), emails: [], phones: [], addresses: [],
            emailEntries: emails, phoneEntries: phones, addressEntries: addrs,
            urls: c.urlAddresses.map { UrlEntry(label: canonicalLabel($0.label), value: $0.value as String) },
            socialProfiles: c.socialProfiles.map { SocialEntry(service: clean($0.value.service), username: clean($0.value.username), url: clean($0.value.urlString)) },
            birthday: bday, hasPhoto: c.imageDataAvailable, notesAvailable: false, container: containerOf(contact: c.identifier))
        let keepName = r.fullName
        finalize(&r)
        if !keepName.isEmpty { r.fullName = keepName }
        return r
    }

    func search(_ spec: SearchSpec) throws -> [ContactRecord] {
        try requireAccess()
        do {
            let q = clean(spec.query), n = clean(spec.name), e = clean(spec.email), p = clean(spec.phone), o = clean(spec.organization)
            var found: [CNContact]? = nil
            // Predicate fast paths for a single criterion; fall back to enumerate + filter when they return nothing.
            if q == nil, p == nil, o == nil, let nm = n, e == nil {
                let hit = try fetch(CNContact.predicateForContacts(matchingName: nm))
                if !hit.isEmpty { found = hit }
            } else if q == nil, p == nil, o == nil, n == nil, let em = e, em.contains("@") {
                let hit = try fetch(CNContact.predicateForContacts(matchingEmailAddress: em))
                if !hit.isEmpty { found = hit }
            }
            if let f = found { return sortRecords(f.map(record)) }
            let all = try fetch(nil)
            return sortRecords(all.map(record).filter { recordMatches($0, spec) })
        } catch { throw mapError(error) }
    }

    func get(id: String) throws -> ContactRecord {
        try requireAccess()
        do {
            guard let c = try fetch(CNContact.predicateForContacts(withIdentifiers: [id])).first else { throw HelperError.notFound("No contact with id \(id)") }
            return record(c)
        } catch { throw mapError(error) }
    }

    private func groupRecord(_ g: CNGroup) throws -> GroupRecord {
        let req = CNContactFetchRequest(keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
        req.predicate = CNContact.predicateForContactsInGroup(withIdentifier: g.identifier)
        req.unifyResults = false
        var count = 0
        try store.enumerateContacts(with: req) { _, _ in count += 1 }
        let container = (try? store.containers(matching: CNContainer.predicateForContainerOfGroup(withIdentifier: g.identifier)))?.first.map(containerRef)
        return GroupRecord(id: g.identifier, name: g.name, memberCount: count, container: container)
    }

    func groups() throws -> [GroupRecord] {
        try requireAccess()
        do { return try store.groups(matching: nil).map(groupRecord).sorted { $0.name < $1.name } } catch { throw mapError(error) }
    }

    func members(groupId: String) throws -> (GroupRecord, [ContactRecord]) {
        try requireAccess()
        do {
            guard let g = try store.groups(matching: CNGroup.predicateForGroups(withIdentifiers: [groupId])).first else {
                throw HelperError.notFound("No group with id \(groupId)")
            }
            let list = try fetch(CNContact.predicateForContactsInGroup(withIdentifier: groupId))
            return (try groupRecord(g), sortRecords(list.map(record)))
        } catch { throw mapError(error) }
    }

    private func apply(_ i: ContactInput, to m: CNMutableContact) throws {
        func s(_ cur: String, _ new: String?) -> String { new == nil ? cur : (clean(new) ?? "") }
        m.namePrefix = s(m.namePrefix, i.namePrefix)
        m.givenName = s(m.givenName, i.givenName)
        m.middleName = s(m.middleName, i.middleName)
        m.familyName = s(m.familyName, i.familyName)
        m.nameSuffix = s(m.nameSuffix, i.nameSuffix)
        m.nickname = s(m.nickname, i.nickname)
        m.organizationName = s(m.organizationName, i.org)
        m.departmentName = s(m.departmentName, i.department)
        m.jobTitle = s(m.jobTitle, i.jobTitle)
        if let p = i.resolvedPhones {
            m.phoneNumbers = p.compactMap { v in clean(v.value).map { CNLabeledValue(label: cnLabel(v.label), value: CNPhoneNumber(stringValue: $0)) } }
        }
        if let e = i.resolvedEmails {
            m.emailAddresses = e.compactMap { v in clean(v.value).map { CNLabeledValue(label: cnLabel(v.label), value: $0 as NSString) } }
        }
        if let a = i.addressEntries {
            m.postalAddresses = a.map {
                let pa = CNMutablePostalAddress()
                pa.street = clean($0.street) ?? ""
                pa.city = clean($0.city) ?? ""
                pa.state = clean($0.state) ?? ""
                pa.postalCode = clean($0.postalCode) ?? ""
                pa.country = clean($0.country) ?? ""
                pa.isoCountryCode = clean($0.isoCountryCode) ?? ""
                return CNLabeledValue(label: cnLabel($0.label), value: pa as CNPostalAddress)
            }
        }
        if let u = i.urls {
            m.urlAddresses = u.compactMap { v in clean(v.value).map { CNLabeledValue(label: cnLabel(v.label), value: $0 as NSString) } }
        }
        if let sp = i.socialProfiles {
            m.socialProfiles = sp.map { CNLabeledValue(label: nil, value: CNSocialProfile(urlString: clean($0.url), username: $0.username, userIdentifier: nil, service: $0.service)) }
        }
        if let b = i.birthday {
            if let t = clean(b) {
                let p = try parseBirthday(t)
                m.birthday = DateComponents(year: p.year, month: p.month, day: p.day)
            } else { m.birthday = nil }
        }
    }

    func create(_ input: ContactInput) throws -> ContactRecord {
        try requireAccess()
        try validateInput(input, creating: true)
        do {
            let m = CNMutableContact()
            try apply(input, to: m)
            let req = CNSaveRequest()
            req.add(m, toContainerWithIdentifier: input.containerId)
            try store.execute(req)
            guard let c = try fetch(CNContact.predicateForContacts(withIdentifiers: [m.identifier])).first else {
                throw HelperError(code: .internal_error, message: "Contact was saved but could not be read back")
            }
            return record(c)
        } catch { throw mapError(error) }
    }

    func update(_ input: ContactInput) throws -> ContactRecord {
        try requireAccess()
        try validateInput(input, creating: false)
        guard let id = input.id else { throw HelperError.invalid("id is required") }
        do {
            guard let c = try fetch(CNContact.predicateForContacts(withIdentifiers: [id])).first else { throw HelperError.notFound("No contact with id \(id)") }
            let m = c.mutableCopy() as! CNMutableContact
            try apply(input, to: m)
            let req = CNSaveRequest()
            req.update(m)
            try store.execute(req)
            guard let again = try fetch(CNContact.predicateForContacts(withIdentifiers: [id])).first else { throw HelperError.notFound("No contact with id \(id)") }
            return record(again)
        } catch { throw mapError(error) }
    }

    func addToGroup(contactId: String, groupId: String) throws -> Bool {
        try requireAccess()
        do {
            guard let c = try fetch(CNContact.predicateForContacts(withIdentifiers: [contactId])).first else { throw HelperError.notFound("No contact with id \(contactId)") }
            guard let g = try store.groups(matching: CNGroup.predicateForGroups(withIdentifiers: [groupId])).first else { throw HelperError.notFound("No group with id \(groupId)") }
            let existing = try fetch(CNContact.predicateForContactsInGroup(withIdentifier: groupId))
            if existing.contains(where: { $0.identifier == contactId }) { return false }
            let req = CNSaveRequest()
            req.addMember(c, to: g)
            try store.execute(req)
            return true
        } catch { throw mapError(error) }
    }
}

// MARK: - Command handlers

struct SearchPayload: Decodable { var query: String?; var name: String?; var email: String?; var phone: String?; var organization: String?; var limit: Int? }
struct IdPayload: Decodable { var id: String }
struct GroupMembersPayload: Decodable { var groupId: String; var limit: Int? }
struct AddToGroupPayload: Decodable { var contactId: String; var groupId: String }

struct SearchResult: Encodable { var contacts: [ContactRecord]; var count: Int; var total: Int; var truncated: Bool }
struct GroupsResult: Encodable { var groups: [GroupRecord]; var count: Int }
struct MembersResult: Encodable { var group: GroupRecord; var contacts: [ContactRecord]; var count: Int; var total: Int; var truncated: Bool }
struct AuthResult: Encodable { var status: String; var authorized: Bool; var backend: String }
struct AccessResult: Encodable { var granted: Bool; var status: String; var backend: String }
struct WriteResult: Encodable { var contact: ContactRecord }
struct AddResult: Encodable { var added: Bool; var alreadyMember: Bool; var contactId: String; var groupId: String }

func makeContactsStore() -> any ContactsStore {
    ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE"] == "1" ? FakeContactsStore() : RealContactsStore()
}

private func clampLimit(_ l: Int?) -> Int { min(max(l ?? 25, 1), 100) }

/// Hard deadline for every command except requestAccess (which waits on the user). Emits a failure envelope and exits 0.
private func armWatchdog() {
    let ms = Double(ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_CONTACTS_TIMEOUT_MS"] ?? "") ?? 25000
    DispatchQueue.global().asyncAfter(deadline: .now() + ms / 1000) {
        let env = FailEnvelope(error: ErrorBody(code: "internal", message: "Contacts operation timed out after \(Int(ms)) ms"))
        if let data = try? JSON.encoder().encode(env) {
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data("\n".utf8))
        }
        exit(0)
    }
}

func handleContacts(_ cmd: String, _ payload: Data) async throws -> any Encodable {
    let store = makeContactsStore()
    if cmd != "contacts.requestAccess" { armWatchdog() }
    switch cmd {
    case "contacts.authStatus":
        let s = store.authStatus()
        return AuthResult(status: s, authorized: s == "authorized" || s == "limited", backend: store.backendName)
    case "contacts.requestAccess":
        // Explicit gesture only (documented CLI). Never reached from an MCP tool.
        let granted = try await store.requestAccess()
        return AccessResult(granted: granted, status: store.authStatus(), backend: store.backendName)
    case "contacts.search":
        let p = try JSON.decode(SearchPayload.self, from: payload)
        let spec = SearchSpec(query: p.query, name: p.name, email: p.email, phone: p.phone, organization: p.organization)
        if [p.query, p.name, p.email, p.phone, p.organization].allSatisfy({ clean($0) == nil }) {
            throw HelperError.invalid("Provide at least one of query, name, email, phone, organization.")
        }
        let all = try store.search(spec)
        let limit = clampLimit(p.limit)
        let page = Array(all.prefix(limit))
        return SearchResult(contacts: page, count: page.count, total: all.count, truncated: all.count > page.count)
    case "contacts.get":
        let p = try JSON.decode(IdPayload.self, from: payload)
        return WriteResult(contact: try store.get(id: p.id))
    case "contacts.listGroups":
        let g = try store.groups()
        return GroupsResult(groups: g, count: g.count)
    case "contacts.groupMembers":
        let p = try JSON.decode(GroupMembersPayload.self, from: payload)
        let (g, list) = try store.members(groupId: p.groupId)
        let page = Array(list.prefix(clampLimit(p.limit)))
        return MembersResult(group: g, contacts: page, count: page.count, total: list.count, truncated: list.count > page.count)
    case "contacts.create":
        return WriteResult(contact: try store.create(try JSON.decode(ContactInput.self, from: payload)))
    case "contacts.update":
        return WriteResult(contact: try store.update(try JSON.decode(ContactInput.self, from: payload)))
    case "contacts.addToGroup":
        let p = try JSON.decode(AddToGroupPayload.self, from: payload)
        let added = try store.addToGroup(contactId: p.contactId, groupId: p.groupId)
        return AddResult(added: added, alreadyMember: !added, contactId: p.contactId, groupId: p.groupId)
    case "contacts.photo":
        return try contactsPhotoCommand(store, try JSON.decode(ContactPhotoPayload.self, from: payload))
    case "contacts.setPhoto":
        return try contactsSetPhotoCommand(store, try JSON.decode(ContactSetPhotoPayload.self, from: payload))
    default:
        throw HelperError.invalid("Unknown contacts command: \(cmd)")
    }
}
