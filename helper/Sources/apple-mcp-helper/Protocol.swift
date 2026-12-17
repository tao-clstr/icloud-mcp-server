// JSON envelope, error type and encoding utilities shared by all handlers.
import Foundation

enum ErrorCode: String, Codable { case permission_denied, not_found, invalid, internal_error = "internal", not_implemented }

struct HelperError: Error {
    let code: ErrorCode
    let message: String
    static func notImplemented(_ what: String) -> HelperError { .init(code: .not_implemented, message: "\(what) is not implemented yet") }
    static func invalid(_ m: String) -> HelperError { .init(code: .invalid, message: m) }
    static func notFound(_ m: String) -> HelperError { .init(code: .not_found, message: m) }
    static func permission(_ m: String) -> HelperError { .init(code: .permission_denied, message: m) }
}

struct ErrorBody: Encodable { let code: String; let message: String }

/// Success envelope: {"ok":true,"data":...}
struct OkEnvelope<T: Encodable>: Encodable { let ok = true; let data: T }
/// Failure envelope: {"ok":false,"error":{...}}
struct FailEnvelope: Encodable { let ok = false; let error: ErrorBody }

/// Type-erased Encodable so handlers can return `any Encodable`.
struct AnyEncodable: Encodable {
    let value: any Encodable
    init(_ v: any Encodable) { value = v }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}

struct Empty: Encodable {}

enum JSON {
    static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        e.dateEncodingStrategy = .custom { date, enc in
            var c = enc.singleValueContainer()
            try c.encode(iso8601(date))
        }
        return e
    }
    static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { dec in
            let s = try dec.singleValueContainer().decode(String.self)
            guard let date = parseISO8601(s) else {
                throw DecodingError.dataCorrupted(.init(codingPath: dec.codingPath, debugDescription: "Invalid ISO 8601 date: \(s)"))
            }
            return date
        }
        return d
    }
    /// Decode a payload; an empty body decodes as `{}`.
    static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let body = data.isEmpty ? Data("{}".utf8) : data
        do { return try decoder().decode(type, from: body) }
        catch { throw HelperError.invalid("Bad payload: \(error)") }
    }
}

func iso8601(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: date)
}

func parseISO8601(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withFullDate]
    return f.date(from: s)
}
