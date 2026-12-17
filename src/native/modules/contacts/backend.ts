// Backend contract for the Contacts module. All types are plain JSON-serialisable data.
// `native.ts` implements it with the Swift helper (Contacts.framework); another backend (for example CardDAV) can be plugged in.

export interface ContainerRef { id: string; name: string; type: string }
export interface PhoneEntry { label?: string; value: string; normalized: string }
export interface EmailEntry { label?: string; value: string }
export interface UrlEntry { label?: string; value: string }
export interface AddressEntry {
  label?: string; street?: string; city?: string; state?: string; postalCode?: string; country?: string; isoCountryCode?: string;
  formatted: string;
}
export interface SocialEntry { service?: string; username?: string; url?: string }

export interface Contact {
  id: string;
  uid: string;
  fullName: string;
  givenName?: string;
  familyName?: string;
  middleName?: string;
  namePrefix?: string;
  nameSuffix?: string;
  nickname?: string;
  org?: string;
  department?: string;
  jobTitle?: string;
  emails: string[];
  phones: string[];
  addresses?: string[];
  /** "YYYY-MM-DD", or "--MM-DD" when the year is unknown. */
  birthday?: string;
  note?: string;
  etag?: string;
  // Richer fields (additions).
  emailEntries?: EmailEntry[];
  phoneEntries?: PhoneEntry[];
  addressEntries?: AddressEntry[];
  urls?: UrlEntry[];
  socialProfiles?: SocialEntry[];
  hasPhoto?: boolean;
  /** Always false with this backend: reading notes needs the restricted com.apple.developer.contacts.notes entitlement. */
  notesAvailable?: boolean;
  /** Account / container the record lives in (duplicates across accounts are returned separately). */
  container?: ContainerRef;
}

export interface LabeledValueInput { label?: string; value: string }
export interface AddressInput {
  label?: string; street?: string; city?: string; state?: string; postalCode?: string; country?: string; isoCountryCode?: string;
}
export interface SocialInput { service: string; username: string; url?: string }

/** Create/update payload. On update: omitted = unchanged, "" clears a scalar, a list replaces the stored list. */
export interface ContactInput {
  givenName?: string;
  familyName?: string;
  middleName?: string;
  namePrefix?: string;
  nameSuffix?: string;
  nickname?: string;
  fullName?: string;
  org?: string;
  department?: string;
  jobTitle?: string;
  emails?: string[];
  phones?: string[];
  emailEntries?: LabeledValueInput[];
  phoneEntries?: LabeledValueInput[];
  addressEntries?: AddressInput[];
  urls?: LabeledValueInput[];
  socialProfiles?: SocialInput[];
  birthday?: string;
  /** Not writable with the native backend (restricted entitlement); rejected as invalid input. */
  note?: string;
  /** Create only: account/container to create the contact in (default: the default account). */
  containerId?: string;
}

export interface SearchCriteria { query?: string; name?: string; email?: string; phone?: string; organization?: string }

export interface SearchResult { contacts: Contact[]; count: number; total: number; truncated: boolean }
export interface Group { id: string; name: string; memberCount: number; container?: ContainerRef }
export interface GroupMembersResult { group: Group; contacts: Contact[]; count: number; total: number; truncated: boolean }
export interface AuthStatus {
  status: "authorized" | "limited" | "denied" | "restricted" | "notDetermined" | "unknown";
  authorized: boolean;
  backend: string;
}

export interface ContactsBackend {
  readonly name: string;
  /** Passive: never triggers a permission prompt. */
  authStatus(): Promise<AuthStatus>;
  search(criteria: string | SearchCriteria, limit?: number): Promise<SearchResult>;
  get(id: string): Promise<Contact>;
  create(input: ContactInput): Promise<Contact>;
  update(id: string, input: ContactInput): Promise<Contact>;
  listGroups(): Promise<{ groups: Group[]; count: number }>;
  groupMembers(groupId: string, limit?: number): Promise<GroupMembersResult>;
  addToGroup(contactId: string, groupId: string): Promise<{ added: boolean; alreadyMember: boolean; contactId: string; groupId: string }>;
  /** JPEG photo of a contact (base64 in `data`); throws NotFoundError when the contact has no photo. */
  getPhoto(id: string, opts?: { maxDimension?: number; quality?: number; full?: boolean }): Promise<import("./photo.js").ContactPhoto>;
  /** Replace the photo from an existing image file. Never deletes anything. */
  setPhoto(id: string, path: string): Promise<{ id: string; ok: boolean }>;
  // Deliberately no delete.
}
