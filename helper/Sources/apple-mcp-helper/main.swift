// Dispatcher: argv[1] = command, stdin = JSON payload, stdout = JSON envelope. Exit code 0 even on handled errors
// (the envelope carries them); non-zero only on a crash. `version` and `ping` open no app and need no permission.
import Foundation

let helperVersion = "0.1.0"

func route(_ cmd: String, _ payload: Data) async throws -> any Encodable {
    switch cmd {
    case "version": return ["version": helperVersion]
    case "ping": return ["pong": "ok", "version": helperVersion]
    case _ where cmd.hasPrefix("reminders."): return try await handleReminders(cmd, payload)
    case _ where cmd.hasPrefix("calendar."): return try await handleCalendar(cmd, payload)
    case _ where cmd.hasPrefix("contacts."): return try await handleContacts(cmd, payload)
    case _ where cmd.hasPrefix("photos."): return try await handlePhotos(cmd, payload)
    default: throw HelperError.invalid("Unknown command: \(cmd)")
    }
}

func emit<T: Encodable>(_ value: T) {
    let enc = JSON.encoder()
    if let data = try? enc.encode(value) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }
}

func runMain() async {
    let args = CommandLine.arguments
    guard args.count >= 2 else {
        emit(FailEnvelope(error: ErrorBody(code: "invalid", message: "Usage: apple-mcp-helper <command> (JSON payload on stdin)")))
        return
    }
    let cmd = args[1]
    let input = readAllStdin()
    do {
        let result = try await route(cmd, input)
        emit(OkEnvelope(data: AnyEncodable(result)))
    } catch let e as HelperError {
        let code = e.code == .not_implemented ? "internal" : e.code.rawValue
        emit(FailEnvelope(error: ErrorBody(code: code, message: e.message)))
    } catch {
        emit(FailEnvelope(error: ErrorBody(code: "internal", message: "\(error)")))
    }
}

func readAllStdin() -> Data {
    // A TTY stdin means nobody piped a payload: do not block.
    if isatty(STDIN_FILENO) != 0 { return Data() }
    return FileHandle.standardInput.readDataToEndOfFile()
}

await runMain()
