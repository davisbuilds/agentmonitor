// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "AgentMonitorBar",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .library(name: "AgentMonitorBarCore", targets: ["AgentMonitorBarCore"]),
        .executable(name: "AgentMonitorBar", targets: ["AgentMonitorBar"]),
    ],
    targets: [
        .target(
            name: "AgentMonitorBarCore",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .executableTarget(
            name: "AgentMonitorBar",
            dependencies: ["AgentMonitorBarCore"],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "AgentMonitorBarCoreTests",
            dependencies: ["AgentMonitorBarCore"],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
