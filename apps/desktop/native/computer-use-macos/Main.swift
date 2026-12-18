import AppKit
import ApplicationServices
import Darwin
import Foundation

private final class ExitCodeBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int32 = 0

    func set(_ code: Int32) {
        lock.lock()
        value = code
        lock.unlock()
    }

    func get() -> Int32 {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

@main
struct TBoatComputerUseMain {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        Permissions.ensureSelfResponsibleIfNeeded()

        // Enforce a bounded global AX IPC timeout across all AXUIElement instances in this process.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)

        let args = Array(CommandLine.arguments.dropFirst())
        if args.isEmpty || args.contains("--help") || args.contains("-h") {
            printUsage()
            exit(args.isEmpty ? 2 : 0)
        }

        if args.contains("--permission-status") {
            let promptAX = args.contains("--prompt-accessibility")
            let promptScreen = args.contains("--prompt-screenshots")
            let payload = Permissions.statusCLIJSON(
                promptAccessibility: promptAX,
                promptScreenshots: promptScreen
            )
            do {
                let data = try payload.toJSONData(sortedKeys: true)
                if let str = String(data: data, encoding: .utf8) {
                    print(str)
                    fflush(stdout)
                }
                exit(0)
            } catch {
                fputs("Failed to serialize permission status: \(error.localizedDescription)\n", stderr)
                exit(1)
            }
        }

        var sockPath: String?
        var tokenPath: String?

        var i = 0
        while i < args.count {
            let arg = args[i]
            switch arg {
            case "--agent":
                guard i + 1 < args.count else {
                    fputs("Missing value for --agent\n", stderr)
                    exit(2)
                }
                sockPath = args[i + 1]
                i += 2
            case "--token-file":
                guard i + 1 < args.count else {
                    fputs("Missing value for --token-file\n", stderr)
                    exit(2)
                }
                tokenPath = args[i + 1]
                i += 2
            case "--self-responsible":
                i += 1
            default:
                fputs("Unknown argument: \(arg)\n", stderr)
                printUsage()
                exit(2)
            }
        }

        guard let socket = sockPath, !socket.isEmpty,
              let token = tokenPath, !token.isEmpty
        else {
            fputs("Both --agent <sockPath> and --token-file <tokenPath> are required.\n", stderr)
            printUsage()
            exit(2)
        }

        // Initialize AppKit on the main thread so NSWorkspace.runningApplications,
        // NSRunningApplication KVO state (isActive/isTerminated), and HIToolbox stay live.
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)

        let executor = ActionExecutor()
        let exitCodeBox = ExitCodeBox()

        do {
            let server = try SocketServer(
                sockPath: socket,
                tokenPath: token,
                onDisconnectOrShutdown: {
                    ControlOverlay.shared.hideImmediately()
                }
            ) { method, params in
                try executor.dispatch(method: method, params: params)
            }
            try server.prepare()

            let serverThread = Thread {
                let code = server.runLoop()
                exitCodeBox.set(code)
                stopMainRunLoop()
            }
            serverThread.name = "com.tboat.computer-use.socket-server"
            serverThread.start()

            app.run()
            exit(exitCodeBox.get())
        } catch let err as HelperError {
            fputs("[\(err.code.rawValue)] \(err.message)\n", stderr)
            exit(1)
        } catch {
            fputs("Fatal error: \(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }

    private static func stopMainRunLoop() {
        DispatchQueue.main.async {
            ControlOverlay.shared.hideImmediatelyOnMain()
            NSApplication.shared.stop(nil)
            if let dummy = NSEvent.otherEvent(
                with: .applicationDefined,
                location: .zero,
                modifierFlags: [],
                timestamp: 0,
                windowNumber: 0,
                context: nil,
                subtype: 0,
                data1: 0,
                data2: 0
            ) {
                NSApplication.shared.postEvent(dummy, atStart: true)
            }
            CFRunLoopStop(CFRunLoopGetMain())
        }
    }

    private static func printUsage() {
        let msg = """
        Usage:
          tboat-computer-use-macos --permission-status [--prompt-accessibility] [--prompt-screenshots]
          tboat-computer-use-macos --agent <sockPath> --token-file <tokenPath> [--self-responsible]
        """
        fputs(msg + "\n", stderr)
    }
}
