// swift-tools-version:6.0
// Swift helper for EventKit (Reminders, Calendar), Contacts and Photos. Spawned by the TypeScript server.
// The Info.plist is embedded in the binary so macOS TCC can show permission prompts for a CLI tool.
import PackageDescription

let package = Package(
    name: "apple-mcp-helper",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "apple-mcp-helper",
            path: "Sources/apple-mcp-helper",
            swiftSettings: [.swiftLanguageMode(.v6)],
            linkerSettings: [
                .unsafeFlags([
                    "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
                    "-Xlinker", "Resources/Info.plist",
                ])
            ]
        )
    ]
)
