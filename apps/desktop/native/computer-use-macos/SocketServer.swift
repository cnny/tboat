import Darwin
import Foundation

/// Unix-domain NDJSON RPC server with constant-time per-request token auth,
/// peer UID validation (`getpeereid`), pre-auth read deadline, bounded NDJSON framing,
/// unclaimed-session deadline (30s), cooperative shutdown preserving in-flight `defer` cleanup,
/// and level-triggered kqueue full-hangup monitoring (safe under half-close `SHUT_WR`).
final class SocketServer: @unchecked Sendable {
    typealias RequestHandler = @Sendable (_ method: String, _ params: [String: Any]) throws -> (result: JSONValue, shouldTerminate: Bool)

    private static let maxLineBytes = 2 * 1024 * 1024 // 2 MB cap per NDJSON line
    private static let preAuthTimeoutSeconds: Double = 5.0
    private static let shutdownHardDeadlineSeconds: Double = 5.0

    private let sockPath: String
    private let expectedToken: String
    private let handler: RequestHandler
    private let onDisconnectOrShutdown: (@Sendable () -> Void)?
    private let unclaimedTimeoutSeconds: Double

    private let stateLock = NSLock()
    private var listenFd: Int32 = -1
    private var wakeReadFd: Int32 = -1
    private var wakeWriteFd: Int32 = -1
    private var isShuttingDown = false
    private var shutdownExitCode: Int32 = 0
    private var hasAuthenticatedClient = false
    private var inFlightRPC = false

    private var unclaimedTimer: DispatchSourceTimer?
    private var hardShutdownTimer: DispatchSourceTimer?
    private var sigTermSource: DispatchSourceSignal?
    private var sigIntSource: DispatchSourceSignal?
    private let rpcQueue = DispatchQueue(label: "com.tboat.computer-use.rpc")
    private let controlQueue = DispatchQueue(label: "com.tboat.computer-use.control")

    init(
        sockPath: String,
        tokenPath: String,
        unclaimedTimeoutSeconds: Double = 30.0,
        onDisconnectOrShutdown: (@Sendable () -> Void)? = nil,
        handler: @escaping RequestHandler
    ) throws {
        self.sockPath = sockPath
        self.unclaimedTimeoutSeconds = unclaimedTimeoutSeconds
        self.onDisconnectOrShutdown = onDisconnectOrShutdown
        self.handler = handler

        let rawToken = try String(contentsOfFile: tokenPath, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawToken.isEmpty else {
            throw HelperError(.invalidArgument, "Token file '\(tokenPath)' is empty.")
        }
        self.expectedToken = rawToken
    }

    /// Initializes the self-pipe, listening Unix socket, signal handlers, and unclaimed timer.
    /// Must be called before `runLoop()`.
    func prepare() throws {
        try setupWakePipe()
        do {
            try setupListeningSocket()
        } catch {
            closeWakePipe()
            throw error
        }
        installSignalHandlers()
        armUnclaimedDeadline()
    }

    /// Runs the blocking accept/serve loop on a background thread and returns the process exit code.
    func runLoop() -> Int32 {
        defer {
            cleanupAndClose()
        }

        while true {
            if checkShuttingDown() {
                break
            }

            let lfd = currentListenFd()
            let wrfd = currentWakeReadFd()
            guard lfd >= 0 else {
                break
            }

            var pfds: [pollfd] = [
                pollfd(fd: lfd, events: Int16(POLLIN), revents: 0),
                pollfd(fd: wrfd, events: Int16(POLLIN), revents: 0),
            ]
            let nfds: nfds_t = wrfd >= 0 ? 2 : 1
            let pollRes = Darwin.poll(&pfds, nfds, -1)
            if pollRes < 0 {
                if errno == EINTR { continue }
                break
            }

            if wrfd >= 0 && (pfds[1].revents & Int16(POLLIN)) != 0 {
                drainPipe(wrfd)
                if checkShuttingDown() {
                    break
                }
            }

            if (pfds[0].revents & Int16(POLLIN | POLLHUP | POLLERR | POLLNVAL)) == 0 {
                continue
            }

            var clientAddr = sockaddr_un()
            var addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.accept(lfd, saPtr, &addrLen)
                }
            }

            if clientFd < 0 {
                let err = errno
                if err == EINTR || err == EAGAIN || err == EWOULDBLOCK {
                    continue
                }
                if checkShuttingDown() {
                    break
                }
                break
            }

            setCloseOnExec(clientFd)

            if !verifyPeerUID(clientFd) {
                Darwin.close(clientFd)
                continue
            }

            let wasAuthenticatedSession = serveConnection(clientFd)
            Darwin.close(clientFd)

            if wasAuthenticatedSession || checkShuttingDown() {
                break
            }
        }

        return currentShutdownExitCode()
    }

    // MARK: - Socket & Wake Pipe Setup

    private func setupWakePipe() throws {
        var fds: [Int32] = [-1, -1]
        guard Darwin.pipe(&fds) == 0 else {
            throw HelperError(.accessibilityError, "Failed to create shutdown wake pipe: errno \(errno).")
        }
        setCloseOnExec(fds[0])
        setCloseOnExec(fds[1])
        setNonBlocking(fds[0])
        setNonBlocking(fds[1])
        stateLock.lock()
        wakeReadFd = fds[0]
        wakeWriteFd = fds[1]
        stateLock.unlock()
    }

    private func closeWakePipe() {
        stateLock.lock()
        let rfd = wakeReadFd
        let wfd = wakeWriteFd
        wakeReadFd = -1
        wakeWriteFd = -1
        stateLock.unlock()
        if rfd >= 0 { Darwin.close(rfd) }
        if wfd >= 0 { Darwin.close(wfd) }
    }

    private func signalWakePipe() {
        stateLock.lock()
        let wfd = wakeWriteFd
        stateLock.unlock()
        guard wfd >= 0 else { return }
        var byte: UInt8 = 1
        _ = Darwin.write(wfd, &byte, 1)
    }

    private func drainPipe(_ fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 64)
        while Darwin.read(fd, &buf, buf.count) > 0 {}
    }

    private func setCloseOnExec(_ fd: Int32) {
        let flags = Darwin.fcntl(fd, F_GETFD)
        if flags >= 0 {
            _ = Darwin.fcntl(fd, F_SETFD, flags | FD_CLOEXEC)
        }
    }

    private func setNonBlocking(_ fd: Int32) {
        let flags = Darwin.fcntl(fd, F_GETFL)
        if flags >= 0 {
            _ = Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
    }

    private func setReceiveTimeout(_ fd: Int32, seconds: Double) {
        var tv = timeval()
        if seconds > 0 {
            tv.tv_sec = Int(seconds)
            tv.tv_usec = Int32((seconds - floor(seconds)) * 1_000_000)
        }
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    }

    private func setupListeningSocket() throws {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxPathBytes = MemoryLayout.size(ofValue: addr.sun_path)
        let pathUTF8 = Array(sockPath.utf8)
        guard pathUTF8.count < maxPathBytes else {
            throw HelperError(.invalidArgument, "Unix socket path exceeds maximum length (\(maxPathBytes - 1) bytes).")
        }

        // Remove stale socket file if present.
        _ = Darwin.unlink(sockPath)

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw HelperError(.accessibilityError, "Failed to create Unix socket: errno \(errno).")
        }

        setCloseOnExec(fd)
        var noSigPipe: Int32 = 1
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        _ = Darwin.fchmod(fd, 0o600)

        withUnsafeMutablePointer(to: &addr.sun_path) { sunPathPtr in
            sunPathPtr.withMemoryRebound(to: CChar.self, capacity: maxPathBytes) { buf in
                for i in 0..<pathUTF8.count {
                    buf[i] = CChar(bitPattern: pathUTF8[i])
                }
                buf[pathUTF8.count] = 0
            }
        }

        // Bind without mutating process-global umask; enforce 0600 immediately and verify peer UID on accept.
        let bindResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }

        guard bindResult == 0 else {
            let err = errno
            Darwin.close(fd)
            throw HelperError(.accessibilityError, "Failed to bind Unix socket at '\(sockPath)': errno \(err).")
        }

        _ = Darwin.chmod(sockPath, 0o600)

        guard Darwin.listen(fd, 8) == 0 else {
            let err = errno
            Darwin.close(fd)
            _ = Darwin.unlink(sockPath)
            throw HelperError(.accessibilityError, "Failed to listen on Unix socket: errno \(err).")
        }

        setNonBlocking(fd)
        stateLock.lock()
        listenFd = fd
        stateLock.unlock()
    }

    private func verifyPeerUID(_ fd: Int32) -> Bool {
        var peerUid: uid_t = 0
        var peerGid: gid_t = 0
        guard Darwin.getpeereid(fd, &peerUid, &peerGid) == 0 else {
            return false
        }
        return peerUid == Darwin.getuid()
    }

    // MARK: - Signal Handlers & Deadlines

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)

        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: controlQueue)
        term.setEventHandler { [weak self] in
            self?.requestShutdown(exitCode: 0)
        }
        term.resume()
        sigTermSource = term

        let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: controlQueue)
        intr.setEventHandler { [weak self] in
            self?.requestShutdown(exitCode: 0)
        }
        intr.resume()
        sigIntSource = intr
    }

    private func armUnclaimedDeadline() {
        let timer = DispatchSource.makeTimerSource(queue: controlQueue)
        timer.schedule(deadline: .now() + unclaimedTimeoutSeconds)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let claimed = self.hasAuthenticatedClient
            self.stateLock.unlock()
            if !claimed {
                self.requestShutdown(exitCode: 0)
            }
        }
        timer.resume()
        unclaimedTimer = timer
    }

    private func cancelUnclaimedDeadline() {
        controlQueue.async { [weak self] in
            self?.unclaimedTimer?.cancel()
            self?.unclaimedTimer = nil
        }
    }

    /// Starts a level-triggered kqueue monitor on the authenticated client socket so full peer
    /// disconnect/crash mid-RPC initiates cooperative shutdown without prematurely killing half-closed (`SHUT_WR`) RPCs.
    private func startHangupMonitor(for fd: Int32) -> (() -> Void) {
        let dupFd = Darwin.dup(fd)
        var donePipe: [Int32] = [-1, -1]
        guard dupFd >= 0, Darwin.pipe(&donePipe) == 0 else {
            if dupFd >= 0 { Darwin.close(dupFd) }
            return {}
        }
        setCloseOnExec(dupFd)
        setCloseOnExec(donePipe[0])
        setCloseOnExec(donePipe[1])
        setNonBlocking(donePipe[0])
        setNonBlocking(donePipe[1])

        let readDoneFd = donePipe[0]
        let writeDoneFd = donePipe[1]

        let stopOnce = NSLock()
        var stopped = false
        let stopMonitor: () -> Void = {
            stopOnce.lock()
            defer { stopOnce.unlock() }
            guard !stopped else { return }
            stopped = true
            var b: UInt8 = 1
            _ = Darwin.write(writeDoneFd, &b, 1)
            Darwin.close(writeDoneFd)
        }

        Thread.detachNewThread { [weak self] in
            defer {
                Darwin.close(dupFd)
                Darwin.close(readDoneFd)
            }

            let kq = Darwin.kqueue()
            guard kq >= 0 else { return }
            defer { Darwin.close(kq) }

            let writeProbeKq = Darwin.kqueue()
            guard writeProbeKq >= 0 else { return }
            defer { Darwin.close(writeProbeKq) }

            var writeReg = kevent64_s(
                ident: UInt64(dupFd),
                filter: Int16(EVFILT_WRITE),
                flags: UInt16(EV_ADD),
                fflags: 0,
                data: 0,
                udata: 0,
                ext: (0, 0)
            )
            guard Darwin.kevent64(writeProbeKq, &writeReg, 1, nil, 0, 0, nil) >= 0 else { return }

            var changes = [
                kevent64_s(
                    ident: UInt64(dupFd),
                    filter: Int16(EVFILT_READ),
                    flags: UInt16(EV_ADD),
                    fflags: 0,
                    data: 0,
                    udata: 0,
                    ext: (0, 0)
                ),
                kevent64_s(
                    ident: UInt64(readDoneFd),
                    filter: Int16(EVFILT_READ),
                    flags: UInt16(EV_ADD),
                    fflags: 0,
                    data: 0,
                    udata: 0,
                    ext: (0, 0)
                ),
            ]
            guard Darwin.kevent64(kq, &changes, 2, nil, 0, 0, nil) >= 0 else { return }

            var events = [kevent64_s(), kevent64_s()]
            var readEofObserved = false

            while true {
                if self?.checkShuttingDown() == true {
                    return
                }

                if readEofObserved {
                    // Peer closed its write side; distinguish full close/crash (EVFILT_WRITE EV_EOF)
                    // from a valid half-close SHUT_WR waiting for an in-flight response.
                    var zeroTs = timespec(tv_sec: 0, tv_nsec: 0)
                    var writeEv = kevent64_s()
                    let wn = Darwin.kevent64(writeProbeKq, nil, 0, &writeEv, 1, 0, &zeroTs)
                    if wn > 0 && (writeEv.flags & UInt16(EV_EOF)) != 0 {
                        self?.requestShutdown(exitCode: 0)
                        return
                    }
                    // Wait briefly on done pipe before re-probing write EOF.
                    var pfd = pollfd(fd: readDoneFd, events: Int16(POLLIN), revents: 0)
                    let pr = Darwin.poll(&pfd, 1, 200)
                    if pr > 0 {
                        return
                    }
                    continue
                }

                var ts = timespec(tv_sec: 1, tv_nsec: 0)
                let n = Darwin.kevent64(kq, nil, 0, &events, 2, 0, &ts)
                if n < 0 {
                    if errno == EINTR { continue }
                    return
                }
                if n == 0 { continue }

                for idx in 0..<Int(n) {
                    let ev = events[idx]
                    if ev.ident == UInt64(readDoneFd) {
                        return
                    }
                    if ev.ident == UInt64(dupFd) && (ev.flags & UInt16(EV_EOF)) != 0 {
                        readEofObserved = true
                    }
                }
            }
        }

        return stopMonitor
    }

    // MARK: - Connection Loop

    private func serveConnection(_ fd: Int32) -> Bool {
        var noSigPipe: Int32 = 1
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        setReceiveTimeout(fd, seconds: Self.preAuthTimeoutSeconds)
        setNonBlocking(fd)

        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 65_536)
        var authenticatedThisConn = false
        var stopHangupMonitor: (() -> Void)? = nil
        let preAuthDeadline = CFAbsoluteTimeGetCurrent() + Self.preAuthTimeoutSeconds

        defer {
            stopHangupMonitor?()
            if authenticatedThisConn {
                onDisconnectOrShutdown?()
            }
        }

        while true {
            if checkShuttingDown() {
                break
            }

            let wrfd = currentWakeReadFd()
            var pfds: [pollfd] = [
                pollfd(fd: fd, events: Int16(POLLIN), revents: 0),
                pollfd(fd: wrfd, events: Int16(POLLIN), revents: 0),
            ]
            let nfds: nfds_t = wrfd >= 0 ? 2 : 1

            let timeoutMs: Int32
            if authenticatedThisConn {
                timeoutMs = -1
            } else {
                let remaining = preAuthDeadline - CFAbsoluteTimeGetCurrent()
                if remaining <= 0 {
                    return false
                }
                timeoutMs = max(1, Int32(ceil(remaining * 1000.0)))
            }

            let pollRes = Darwin.poll(&pfds, nfds, timeoutMs)
            if pollRes < 0 {
                if errno == EINTR { continue }
                break
            }
            if pollRes == 0 {
                if !authenticatedThisConn {
                    return false
                }
                continue
            }

            if wrfd >= 0 && (pfds[1].revents & Int16(POLLIN)) != 0 {
                drainPipe(wrfd)
                if checkShuttingDown() {
                    break
                }
            }

            if (pfds[0].revents & Int16(POLLIN | POLLHUP | POLLERR)) == 0 {
                continue
            }

            let bytesRead = Darwin.read(fd, &chunk, chunk.count)
            if bytesRead < 0 {
                let err = errno
                if err == EINTR || err == EAGAIN || err == EWOULDBLOCK {
                    continue
                }
                break
            }
            if bytesRead == 0 {
                break
            }

            buffer.append(contentsOf: chunk[0..<bytesRead])

            while let newlineIdx = buffer.firstIndex(of: 0x0A) {
                let lineLength = newlineIdx - buffer.startIndex
                if lineLength > Self.maxLineBytes {
                    writeNDJSON(
                        ProtocolResponses.error(
                            id: .null,
                            code: .invalidArgument,
                            message: "RPC request line exceeds maximum length (\(Self.maxLineBytes) bytes)."
                        ),
                        to: fd
                    )
                    return authenticatedThisConn
                }

                let lineData = Data(buffer[buffer.startIndex..<newlineIdx])
                buffer.removeSubrange(buffer.startIndex...newlineIdx)

                if lineData.isEmpty {
                    continue
                }

                let (response, didAuth, shouldTerminate) = processLine(
                    lineData,
                    alreadyAuthenticated: authenticatedThisConn
                )
                if didAuth && !authenticatedThisConn {
                    authenticatedThisConn = true
                    setReceiveTimeout(fd, seconds: 0)
                    stateLock.lock()
                    hasAuthenticatedClient = true
                    stateLock.unlock()
                    cancelUnclaimedDeadline()
                    stopHangupMonitor = startHangupMonitor(for: fd)
                }

                if let resp = response {
                    writeNDJSON(resp, to: fd)
                }

                if !didAuth && !authenticatedThisConn {
                    return false
                }

                if shouldTerminate {
                    requestShutdown(exitCode: 0)
                    return true
                }

                if checkShuttingDown() {
                    return authenticatedThisConn
                }
            }

            if buffer.count > Self.maxLineBytes {
                writeNDJSON(
                    ProtocolResponses.error(
                        id: .null,
                        code: .invalidArgument,
                        message: "RPC request line exceeds maximum length (\(Self.maxLineBytes) bytes)."
                    ),
                    to: fd
                )
                return authenticatedThisConn
            }
        }

        return authenticatedThisConn
    }

    private func processLine(
        _ lineData: Data,
        alreadyAuthenticated: Bool
    ) -> (response: JSONValue?, authenticated: Bool, shouldTerminate: Bool) {
        let parsedAny: Any
        do {
            parsedAny = try JSONSerialization.jsonObject(with: lineData, options: [])
        } catch {
            return (
                ProtocolResponses.error(id: .null, code: .invalidArgument, message: "Malformed JSON request."),
                alreadyAuthenticated,
                false
            )
        }

        guard let obj = parsedAny as? [String: Any] else {
            return (
                ProtocolResponses.error(id: .null, code: .invalidArgument, message: "RPC request must be a JSON object."),
                alreadyAuthenticated,
                false
            )
        }

        let reqId = JSONValue.fromAny(obj["id"])
        let token = obj["token"] as? String
        guard let providedToken = token, Security.constantTimeEquals(providedToken, expectedToken) else {
            return (
                ProtocolResponses.error(id: reqId, code: .permissionDenied, message: "Invalid or missing RPC authentication token."),
                false,
                false
            )
        }

        guard let method = obj["method"] as? String, !method.isEmpty else {
            return (
                ProtocolResponses.error(id: reqId, code: .invalidArgument, message: "Missing RPC 'method'."),
                true,
                false
            )
        }

        let params = (obj["params"] as? [String: Any]) ?? [:]

        var outResponse: JSONValue = ProtocolResponses.error(id: reqId, code: .accessibilityError, message: "Unhandled RPC error.")
        var shouldTerminate = false

        setInFlightRPC(true)
        defer { setInFlightRPC(false) }

        rpcQueue.sync {
            do {
                let (result, terminate) = try handler(method, params)
                outResponse = ProtocolResponses.success(id: reqId, result: result)
                shouldTerminate = terminate
            } catch let err as HelperError {
                outResponse = ProtocolResponses.error(id: reqId, code: err.code, message: err.message)
            } catch {
                outResponse = ProtocolResponses.error(id: reqId, code: .accessibilityError, message: error.localizedDescription)
            }
        }

        return (outResponse, true, shouldTerminate)
    }

    private func writeNDJSON(_ value: JSONValue, to fd: Int32) {
        guard var data = try? value.toJSONData() else { return }
        data.append(0x0A)
        let deadline = CFAbsoluteTimeGetCurrent() + 5.0

        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var written = 0
            while written < data.count {
                let n = Darwin.write(fd, base.advanced(by: written), data.count - written)
                if n < 0 {
                    let err = errno
                    if err == EINTR { continue }
                    if err == EAGAIN || err == EWOULDBLOCK {
                        let remaining = deadline - CFAbsoluteTimeGetCurrent()
                        if remaining <= 0 { return }
                        var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                        let pr = Darwin.poll(&pfd, 1, max(1, Int32(ceil(remaining * 1000.0))))
                        if pr <= 0 { return }
                        continue
                    }
                    return
                }
                if n == 0 { return }
                written += n
            }
        }
    }

    // MARK: - State & Cooperative Shutdown

    private func currentListenFd() -> Int32 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return listenFd
    }

    private func currentWakeReadFd() -> Int32 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return wakeReadFd
    }

    private func setInFlightRPC(_ active: Bool) {
        stateLock.lock()
        inFlightRPC = active
        stateLock.unlock()
    }

    private func checkShuttingDown() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isShuttingDown
    }

    private func currentShutdownExitCode() -> Int32 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return shutdownExitCode
    }

    /// Initiates cooperative shutdown so any active RPC completes its `defer` cleanup
    /// (SLPS key-window resign & clipboard restoration) before the process exits.
    /// A bounded hard deadline guarantees eventual termination if an external IPC wedges.
    private func requestShutdown(exitCode: Int32) {
        stateLock.lock()
        if isShuttingDown {
            stateLock.unlock()
            return
        }
        isShuttingDown = true
        shutdownExitCode = exitCode
        let lfd = listenFd
        listenFd = -1
        let activeRpc = inFlightRPC
        stateLock.unlock()

        if lfd >= 0 {
            Darwin.close(lfd)
        }
        _ = Darwin.unlink(sockPath)
        cancelUnclaimedDeadline()
        onDisconnectOrShutdown?()
        signalWakePipe()

        let hardDeadline = activeRpc ? Self.shutdownHardDeadlineSeconds : 2.0
        controlQueue.async { [weak self] in
            guard let self = self else { return }
            self.hardShutdownTimer?.cancel()
            let timer = DispatchSource.makeTimerSource(queue: self.controlQueue)
            timer.schedule(deadline: .now() + hardDeadline)
            timer.setEventHandler { [weak self] in
                if let path = self?.sockPath {
                    _ = Darwin.unlink(path)
                }
                Darwin._exit(exitCode)
            }
            timer.resume()
            self.hardShutdownTimer = timer
        }
    }

    private func cleanupAndClose() {
        stateLock.lock()
        isShuttingDown = true
        let lfd = listenFd
        listenFd = -1
        stateLock.unlock()

        if lfd >= 0 {
            Darwin.close(lfd)
        }
        _ = Darwin.unlink(sockPath)
        closeWakePipe()

        controlQueue.sync {
            unclaimedTimer?.cancel()
            unclaimedTimer = nil
            hardShutdownTimer?.cancel()
            hardShutdownTimer = nil
            sigTermSource?.cancel()
            sigTermSource = nil
            sigIntSource?.cancel()
            sigIntSource = nil
        }
    }
}
