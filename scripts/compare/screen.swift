// Reads what is on the screen of a Mac, and uses the mouse and the keyboard. It knows nothing about the editors, so it
// treats all of them the same. `screen.mjs` builds it, starts it, and talks to it with one JSON object per line.
import AppKit
import CoreMedia
import Foundation
import ScreenCaptureKit
import Vision

struct Failure: Error {
    let text: String
}

let outputLock = NSLock()

func send(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    outputLock.lock()
    defer { outputLock.unlock() }
    FileHandle.standardOutput.write(data + Data([10]))
}

/// Reads the text of each new picture of the screen. While it reads one, newer ones come in, and it goes on with the
/// newest of them. `since` is the time of the first one that it left out, so the error of a time is known.
final class Watcher: NSObject, SCStreamOutput, SCStreamDelegate {
    private let frames = DispatchQueue(label: "frames")
    private let reading = DispatchQueue(label: "reading", qos: .userInitiated)
    private var stream: SCStream?
    private var area = CGRect.zero
    private var newest: (pixels: CVPixelBuffer, at: Double)?
    private var since: Double?
    private var isReading = false

    /// Programs that have a window now are left out of the pictures. So only an editor that starts later is in them.
    func start() async throws {
        if let old = stream {
            stream = nil
            try? await old.stopCapture()
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let main = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == main }), let mode = CGDisplayCopyDisplayMode(main) else {
            throw Failure(text: "The main screen was not found.")
        }
        let filter = SCContentFilter(display: display, excludingApplications: content.applications, exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.width = mode.pixelWidth
        config.height = mode.pixelHeight
        config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = false
        config.queueDepth = 6
        let next = SCStream(filter: filter, configuration: config, delegate: self)
        try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: frames)
        frames.sync {
            area = CGDisplayBounds(main)
            newest = nil
            since = nil
        }
        try await next.startCapture()
        stream = next
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        send(["stopped": error.localizedDescription])
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        // macOS sends a complete picture only when something changed.
        guard type == .screen, buffer.isValid,
              let all = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = all.first?[.status] as? Int, SCFrameStatus(rawValue: status) == .complete,
              let pixels = buffer.imageBuffer
        else { return }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let age = CMTimeGetSeconds(CMTimeSubtract(now, CMSampleBufferGetPresentationTimeStamp(buffer)))
        let at = (Date().timeIntervalSince1970 - age) * 1000
        newest = (pixels, at)
        since = since ?? at
        readNext()
    }

    /// Runs on `frames`.
    private func readNext() {
        guard !isReading, let frame = newest else { return }
        let first = since ?? frame.at
        let area = self.area
        isReading = true
        newest = nil
        since = nil
        reading.async {
            send(["look": ["at": frame.at, "since": first, "lines": self.lines(frame.pixels, area)] as [String: Any]])
            self.frames.async {
                self.isReading = false
                self.readNext()
            }
        }
    }

    private func lines(_ pixels: CVPixelBuffer, _ area: CGRect) -> [[String: Any]] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.recognitionLanguages = ["en-US"]
        request.minimumTextHeight = 0.005
        do {
            try VNImageRequestHandler(cvPixelBuffer: pixels, options: [:]).perform([request])
        } catch {
            send(["stopped": "The text could not be read: \(error.localizedDescription)"])
            return []
        }
        // The middle of a box, in the points that the mouse uses.
        func place(_ text: String, _ box: CGRect) -> [String: Any] {
            ["text": text, "x": area.minX + box.midX * area.width, "y": area.minY + (1 - box.midY) * area.height]
        }
        return (request.results ?? []).compactMap { found in
            guard let best = found.topCandidates(1).first else { return nil }
            var line = place(best.string, found.boundingBox)
            line["words"] = best.string.split(separator: " ").map { word -> [String: Any] in
                let box = try? best.boundingBox(for: word.startIndex..<word.endIndex)
                return place(String(word), box?.boundingBox ?? found.boundingBox)
            }
            return line
        }
    }
}

func post(_ event: CGEvent?) throws {
    guard let event = event else { throw Failure(text: "An input event could not be made.") }
    event.post(tap: .cghidEventTap)
}

func mouse(_ type: CGEventType, _ point: CGPoint) throws {
    let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
    event?.flags = []
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    try post(event)
}

func number(_ command: [String: Any], _ name: String) throws -> Double {
    guard let value = command[name] as? NSNumber else { throw Failure(text: "\(name) is missing.") }
    return value.doubleValue
}

func point(_ command: [String: Any]) throws -> CGPoint {
    CGPoint(x: try number(command, "x"), y: try number(command, "y"))
}

func run(_ command: [String: Any], _ watcher: Watcher) async throws {
    switch command["do"] as? String {
    case "watch":
        try await watcher.start()
    case "click":
        let place = try point(command)
        try mouse(.mouseMoved, place)
        try mouse(.leftMouseDown, place)
        try mouse(.leftMouseUp, place)
    case "scroll":
        let place = try point(command)
        try mouse(.mouseMoved, place)
        let lines = Int32(try number(command, "lines"))
        let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: -lines, wheel2: 0, wheel3: 0)
        event?.location = place
        try post(event)
    case "key":
        let code = CGKeyCode(try number(command, "code"))
        var flags: CGEventFlags = []
        if command["command"] as? Bool == true { flags.insert(.maskCommand) }
        if command["shift"] as? Bool == true { flags.insert(.maskShift) }
        for isDown in [true, false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: isDown)
            event?.flags = flags
            try post(event)
        }
    case "type":
        let all = Array((command["text"] as? String ?? "").utf16)
        // One event takes only a few letters.
        for start in stride(from: 0, to: all.count, by: 16) {
            let part = Array(all[start..<min(start + 16, all.count)])
            for isDown in [true, false] {
                let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: isDown)
                event?.flags = []
                event?.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part)
                try post(event)
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
    case "activate":
        // macOS can refuse this or need a moment. The next keys go to the app in front, so it has to be the right one.
        let app = NSRunningApplication(processIdentifier: pid_t(try number(command, "pid")))
        for _ in 0..<50 {
            if app?.isActive == true { return }
            _ = app?.activate(options: [.activateAllWindows])
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard app?.isActive == true else { throw Failure(text: "the editor did not come to the front") }
    case "quit":
        NSRunningApplication(processIdentifier: pid_t(try number(command, "pid")))?.terminate()
    default:
        throw Failure(text: "This command is not known.")
    }
}

// Some parts of macOS need this before a program without a window can use the screen.
_ = NSApplication.shared

var missing: [String] = []
if !CGPreflightScreenCaptureAccess() {
    _ = CGRequestScreenCaptureAccess()
    missing.append("Screen & System Audio Recording")
}
if !CGPreflightPostEventAccess() {
    _ = CGRequestPostEventAccess()
    missing.append("Accessibility")
}
send(["ready": missing.isEmpty, "missing": missing])
if !missing.isEmpty {
    exit(1)
}

let watcher = Watcher()
Thread.detachNewThread {
    while let line = readLine() {
        guard let command = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else { continue }
        let done = DispatchSemaphore(value: 0)
        Task.detached {
            var answer: [String: Any] = ["id": command["id"] ?? 0]
            do {
                try await run(command, watcher)
            } catch let failure as Failure {
                answer["error"] = failure.text
            } catch {
                answer["error"] = error.localizedDescription
            }
            send(answer)
            done.signal()
        }
        done.wait()
    }
    // The script is gone.
    exit(0)
}
RunLoop.main.run()
