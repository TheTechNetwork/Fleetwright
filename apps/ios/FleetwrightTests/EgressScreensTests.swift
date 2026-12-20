import SwiftUI
import UIKit
import XCTest
@testable import Fleetwright

/// ALLOWING A SITE FROM THE PHONE, AS A PERSON MEETS IT (protocol 31,
/// docs/egress.md "Allowing a site from the phone"): the Sites page, a
/// site's page and the question asked before Allow or Stop allowing is sent,
/// drawn by the app's own views at the largest text iOS has
/// (accessibility 5) and at the default, in light and in dark.
///
/// WHAT IT PROVES THAT EgressTests DOES NOT. EgressTests runs the choices
/// (which buttons, which words) and egress-in-apps.test.js holds the words
/// equal on both phones. Neither drew a screen. These host the real views
/// in a UIHostingController in a window of this app, which these tests run
/// inside, lay them out, and read what VoiceOver reads (each accessibility
/// element's label and traits), what a finger gets (each element's frame),
/// and, for contrast, the pixels drawn. Android proves the same with
/// Robolectric (EgressAllowScreenTest).
///
/// WHAT IT DOES NOT PROVE. A label is the whole string whatever is drawn, so
/// a name that wraps is told from one that is cut by its row's height,
/// beside a row whose name fits. The question is the system's own dialog:
/// these find its title, its words and its answers, in the size it is drawn
/// at, but how iOS lays a dialog out at the largest text is Apple's. And no
/// test here launches the app from a tapped notification: that is in the
/// pull request that added this, with the reason.
///
/// WHAT IT FOUND THE FIRST TIME: a site's row cut its name to one line, and
/// every Stop allowing on the list of what a phone allowed read the same to
/// VoiceOver, with no site. Both fixed with it, as on Android.
final class EgressScreensTests: XCTestCase {
    private let machine = "deb132"
    private let long = "objects.githubusercontent.com"
    private let short = "go.dev"
    private let plain = "deb.debian.org"
    private let mine = "registry.npmjs.org"
    private let everyone = "pypi.org"

    // MARK: - what the fleet says, as the fleet says it

    private var seen: Fleet.HostHealth.EgressSeen {
        let now = Date().timeIntervalSince1970 * 1000
        func blocked(_ host: String, kind: String = "connect", port: Int = 443) -> String {
            #"{"host":"\#(host)","port":\#(port),"kind":"\#(kind)","first":\#(now - 1_800_000),"last":\#(now - 120_000),"lastRefused":\#(now - 120_000),"n":0,"refused":3,"why":"unlisted","sessions":["s1"]}"#
        }
        let json = #"""
        {"recording":true,"readAt":\#(now - 60_000),"people":[{"owner":"person.me","you":true,"sites":[
          \#(blocked(long)), \#(blocked(short)), \#(blocked(plain, kind: "http", port: 80)),
          {"host":"\#(mine)","port":443,"kind":"connect","first":\#(now - 1_200_000),"last":\#(now - 60_000),"n":5,"refused":1,"lastRefused":\#(now - 600_000),"allowedBy":"me","sessions":["s1"]}
        ]}]}
        """#
        return try! JSONDecoder().decode(Fleet.HostHealth.EgressSeen.self, from: Data(json.utf8))
    }

    /// A machine on 31 that this person runs: Allow for both, and Stop allowing for both.
    private var allow: EgressAllow.Machine {
        let json = #"{"machine":{"https":["\#(everyone)"],"http":[]},"people":[{"owner":"person.me","you":true,"https":["\#(mine)"],"http":[]}]}"#
        let allowed = try! JSONDecoder().decode(Fleet.HostHealth.EgressAllowed.self, from: Data(json.utf8))
        return EgressAllow.Machine(speaks: EgressAllow.since, allowed: allowed, runs: true)
    }

    private func site(_ host: String) -> Fleet.HostHealth.EgressSeen.Site {
        seen.people.flatMap(\.sites).first { $0.host == host }!
    }

    // MARK: - the tests

    /// THE CANARY, first by name: one labelled Text, hosted the same way, and
    /// found by the same walk. Everything below reads the tree this reads.
    @MainActor
    func testAAccessibilityTreeIsReadable() async throws {
        let screen = try await Screen(Text("canary").accessibilityLabel("canary label"), size: .large, style: .light, tall: false)
        defer { screen.close() }
        let windows = screen.window.windowScene?.windows.count ?? 0
        XCTAssertNotNil(screen.element { $0.label == "canary label" },
                        "the walk found \(screen.elements.count) elements in this window (\(windows) in the scene): \(screen.labels)")
    }

    /// Every row on the Sites page is one button VoiceOver reads by its site
    /// and its status, 44pt or more each way; a long name wraps rather than
    /// being cut, at the largest text; in both themes.
    @MainActor
    func testSitesRowsAtTheLargestTextNameTheirSiteWholeAndAreBigEnough() async throws {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let screen = try await Screen(SitesView(machine: machine, mode: "allowlist", seen: seen, administers: true,
                                                    allow: allow, settings: Settings()),
                                          size: .accessibilityExtraExtraExtraLarge, style: style)
            defer { screen.close() }
            var heights: [String: CGFloat] = [:]
            for (host, status) in [(long, "Blocked"), (short, "Blocked"), (plain, "Blocked"), (mine, "Allowed")] {
                let row = try XCTUnwrap(screen.element { $0.label.hasPrefix("\(host), ") && $0.isButton },
                                        "\(style.name): no row for \(host). On screen: \(screen.labels)")
                XCTAssertTrue(row.label.hasPrefix("\(host), \(status)"), "\(style.name): \(host)'s row reads “\(row.label)”")
                assertTarget(row, style)
                heights[host] = row.frame.height
            }
            // The long name takes more lines than the short one, so its row
            // is taller: cut to one line, both rows are the same height.
            XCTAssertGreaterThan(heights[long] ?? 0, heights[short] ?? 0,
                                 "\(style.name): \(long)'s row is as tall as \(short)'s: its name was cut to one line")
        }
    }

    /// The list of what a phone allowed, at the default text where a target
    /// is smallest: each Stop allowing says which site to VoiceOver, is 44pt
    /// tall, can be read against the page, and asks first, naming the site.
    @MainActor
    func testEveryStopAllowingNamesItsSiteAndAsksFirst() async throws {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let screen = try await Screen(SitesView(machine: machine, mode: "allowlist", seen: seen, administers: true,
                                                    allow: allow, settings: Settings()),
                                          size: .large, style: style, tall: false)
            defer { screen.close() }
            for (host, words) in [(everyone, "Stop allowing for everyone"), (mine, "Stop allowing for my sessions")] {
                let stop = try XCTUnwrap(screen.element { $0.label == "\(words), \(host)" && $0.isButton },
                                         "\(style.name): no Stop allowing that names \(host). On screen: \(screen.labels)")
                assertTarget(stop, style)
                assertReadable(stop, in: screen, style)
            }
            let stop = try XCTUnwrap(screen.element { $0.label == "Stop allowing for everyone, \(everyone)" })
            let question = try await screen.ask(stop)
            XCTAssertTrue(question.contains { $0.label.contains("Stop allowing \(everyone)?") }, "\(style.name): the question reads \(question.map(\.label))")
            XCTAssertTrue(question.contains { $0.label.contains("Sessions on \(machine) will be refused \(everyone) again, and a connection to it that is open now is closed.") })
            let answer = try XCTUnwrap(question.first { $0.label == "Stop allowing" && $0.isButton }, "\(style.name): no Stop allowing in \(question.map(\.label))")
            assertTarget(answer, style)
            await screen.dismiss()
        }
    }

    /// Allow for my sessions and for everyone on a site's page, at the
    /// largest text: each names its site to VoiceOver, is 44pt or more, can
    /// be read, and asks first with the site and what it opens, both answers
    /// there; a dismissed question sends nothing.
    @MainActor
    func testEachAllowAtTheLargestTextNamesItsSiteAndAsksFirst() async throws {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let screen = try await Screen(SiteView(site: site(long), mode: "allowlist", machine: machine, yours: true,
                                                   allow: allow, settings: Settings()),
                                          size: .accessibilityExtraExtraExtraLarge, style: style)
            defer { screen.close() }
            for (asks, says) in [
                ("Allow for my sessions", "Your sessions on \(machine), the ones running now included, will reach \(long). Whatever they send it leaves the machine."),
                ("Allow for everyone on \(machine)", "Every person’s sessions on \(machine), the ones running now included, will reach \(long). Whatever they send it leaves the machine."),
            ] {
                let button = try XCTUnwrap(screen.element { $0.label == "\(asks), \(long)" && $0.isButton },
                                           "\(style.name): no “\(asks)” that names \(long). On screen: \(screen.labels)")
                assertTarget(button, style)
                let question = try await screen.ask(button)
                XCTAssertTrue(question.contains { $0.label.contains("Allow \(long)?") }, "\(style.name): the question reads \(question.map(\.label))")
                XCTAssertTrue(question.contains { $0.label.contains(says) }, "\(style.name): the question reads \(question.map(\.label))")
                let answer = try XCTUnwrap(question.first { $0.label == "Allow" && $0.isButton }, "\(style.name): no Allow in \(question.map(\.label))")
                assertTarget(answer, style)
                await screen.dismiss()
                // Nothing was sent: the offer is still the offer, not "Asking…".
                XCTAssertNotNil(screen.element { $0.label == "\(asks), \(long)" }, "\(style.name): “\(asks)” went after a dismissed question")
            }
        }
    }

    /// Allow and Allow for everyone in the accent, against the page, in
    /// each theme, at the default text.
    @MainActor
    func testEachAllowCanBeReadInEitherTheme() async throws {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let screen = try await Screen(SiteView(site: site(long), mode: "allowlist", machine: machine, yours: true,
                                                   allow: allow, settings: Settings()),
                                          size: .large, style: style, tall: false)
            defer { screen.close() }
            for asks in ["Allow for my sessions", "Allow for everyone on \(machine)"] {
                let button = try XCTUnwrap(screen.element { $0.label == "\(asks), \(long)" && $0.isButton },
                                           "\(style.name): no “\(asks)” that names \(long). On screen: \(screen.labels)")
                assertTarget(button, style)
                assertReadable(button, in: screen, style)
            }
        }
    }

    // MARK: - checks

    /// 44pt each way, the floor docs/design-system.md sets for anything tappable.
    private func assertTarget(_ e: Screen.Element, _ style: UIUserInterfaceStyle, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertGreaterThanOrEqual(e.frame.height, 44, "\(style.name): “\(e.label)” is \(e.frame.height)pt tall", file: file, line: line)
        XCTAssertGreaterThanOrEqual(e.frame.width, 44, "\(style.name): “\(e.label)” is \(e.frame.width)pt wide", file: file, line: line)
    }

    /// Its words against its ground, from the pixels drawn, at the 4.5:1
    /// WCAG AA asks of text: the ground is the colour most of it is, the
    /// words the colour furthest from that, which anti-aliasing only softens.
    @MainActor
    private func assertReadable(_ e: Screen.Element, in screen: Screen, _ style: UIUserInterfaceStyle, file: StaticString = #filePath, line: UInt = #line) {
        guard let (ink, ground) = screen.colours(in: e.frame) else {
            return XCTFail("\(style.name): “\(e.label)” drew nothing", file: file, line: line)
        }
        let ratio = Contrast.ratio(ink, ground)
        XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(style.name): “\(e.label)” is #\(Contrast.hex(ink)) on #\(Contrast.hex(ground)), \(String(format: "%.2f", ratio)):1",
                                    file: file, line: line)
    }
}

// MARK: - a screen of this app, hosted and read

/// The view in a hosting controller in a window of this app's own scene,
/// with the text size and the theme set as a person sets them (the window's
/// traits, which the system's own dialogs inherit too). Tall enough that a
/// list lays out every row, so nothing has to be scrolled to.
///
/// NOT PRIVATE TO THIS FILE: TappedNotificationScreenTests hosts the whole
/// app with it, and reads the same tree.
@MainActor
final class Screen {
    struct Element {
        let label: String
        let frame: CGRect
        let traits: UIAccessibilityTraits
        let object: NSObject
        var isButton: Bool { traits.contains(.button) }
    }

    let window: UIWindow

    /// `tall` lays a long page out whole; a screen's own height is what the
    /// pixels are read from, which is what a window off the screen may not draw.
    ///
    /// A PAGE IS HOSTED IN A STACK, as the app pushes it. `whole` is the app
    /// from its root, which brings its own tabs and stacks, at a phone's
    /// width whichever simulator this is: unfolded, a Duo would put the list
    /// and its page side by side in a window too narrow for both.
    init<V: View>(_ view: V, size: UIContentSizeCategory, style: UIUserInterfaceStyle, tall: Bool = true, whole: Bool = false) async throws {
        _ = Accessibility.on
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first,
                                  "the app these tests run in has no scene")
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: tall ? 5000 : 844)
        window.traitOverrides.preferredContentSizeCategory = size
        window.traitOverrides.userInterfaceStyle = style
        if whole { window.traitOverrides.horizontalSizeClass = .compact }
        window.rootViewController = UIHostingController(rootView: whole ? AnyView(view) : AnyView(NavigationStack { view }))
        window.makeKeyAndVisible()
        await settle()
    }

    func close() {
        window.rootViewController?.dismiss(animated: false)
        window.isHidden = true
        window.rootViewController = nil
    }

    /// Every accessibility element in this window, as VoiceOver is given them.
    var elements: [Element] { Self.walk(window) }

    /// The labels, and whether accessibility was switched on, for a failure.
    var labels: String { "\(elements.map(\.label)) (accessibility: \(Accessibility.on))" }

    func element(_ matching: (Element) -> Bool) -> Element? { elements.first(where: matching) }

    /// Activated as VoiceOver activates it, and the question it puts up:
    /// every element of every window of the scene once it is there.
    func ask(_ e: Element) async throws -> [Element] {
        let before = Set(elements.map(\.label))
        XCTAssertTrue(e.object.accessibilityActivate(), "“\(e.label)” did not activate")
        await settle(1.0)
        let windows = window.windowScene?.windows ?? [window]
        let all = windows.filter { !$0.isHidden }.flatMap { Self.walk($0) }
        let question = all.filter { !before.contains($0.label) || $0.label == "Allow" || $0.label == "Stop allowing" }
        XCTAssertFalse(question.isEmpty, "“\(e.label)” put up no question")
        return question
    }

    /// Its Cancel where it draws one, else away, as a tap outside it does.
    func dismiss() async {
        let windows = window.windowScene?.windows ?? [window]
        if let cancel = windows.flatMap({ Self.walk($0) }).first(where: { $0.label == "Cancel" && $0.isButton }) {
            _ = cancel.object.accessibilityActivate()
        } else {
            window.rootViewController?.presentedViewController?.dismiss(animated: false)
        }
        await settle(1.0)
    }

    /// The colour most of `rect` is and the one furthest from it, from the
    /// window as drawn.
    func colours(in rect: CGRect) -> (ink: UInt32, ground: UInt32)? {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        guard let cg = image.cgImage?.cropping(to: CGRect(x: rect.minX * 2, y: rect.minY * 2, width: rect.width * 2, height: rect.height * 2)),
              cg.width > 0, cg.height > 0 else { return nil }
        let width = cg.width, height = cg.height
        var pixels = [UInt32](repeating: 0, count: width * height)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
            else { return false }
            context.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        var counts: [UInt32: Int] = [:]
        // RGBA in memory, read as big-endian: 0xRRGGBBxx.
        for p in pixels { counts[UInt32(bigEndian: p) >> 8, default: 0] += 1 }
        guard let ground = counts.max(by: { $0.value < $1.value })?.key, counts.count > 1 else { return nil }
        let ink = counts.keys.max { abs(Contrast.luminance($0) - Contrast.luminance(ground)) < abs(Contrast.luminance($1) - Contrast.luminance(ground)) }!
        return (ink, ground)
    }

    private func settle(_ seconds: Double = 0.6) async {
        window.layoutIfNeeded()
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        window.layoutIfNeeded()
    }

    private static func walk(_ root: NSObject) -> [Element] {
        var out: [Element] = []
        var visited = Set<ObjectIdentifier>()
        func visit(_ o: NSObject) {
            guard visited.insert(ObjectIdentifier(o)).inserted else { return }
            if let view = o as? UIView, view.isHidden { return }
            if o.isAccessibilityElement {
                out.append(Element(label: o.accessibilityLabel ?? "", frame: o.accessibilityFrame, traits: o.accessibilityTraits, object: o))
            }
            if let children = o.accessibilityElements {
                for case let child as NSObject in children { visit(child) }
            } else {
                let count = o.accessibilityElementCount()
                if count != NSNotFound && count > 0 {
                    for i in 0..<count { if let child = o.accessibilityElement(at: i) as? NSObject { visit(child) } }
                }
            }
            if let view = o as? UIView { for sub in view.subviews { visit(sub) } }
        }
        visit(root)
        return out
    }
}

/// ACCESSIBILITY, SWITCHED ON IN THIS PROCESS AS UI AUTOMATION DOES.
/// SwiftUI builds the elements VoiceOver reads only once an assistive
/// technology or UI automation is active, and a unit test is neither:
/// without this the hosted page has no elements at all. The switch is
/// libAccessibility's `_AXSSetAutomationEnabled`, the one Cash App's
/// AccessibilitySnapshot flips (ASAccessibilityEnabler). IT IS A PRIVATE
/// SYMBOL, SO IT LIVES HERE, IN THE TEST BUNDLE, AND NEVER IN THE APP.
private enum Accessibility {
    /// What was found and whether it took, read back.
    static let on: String = {
        let root = ProcessInfo.processInfo.environment["IPHONE_SIMULATOR_ROOT"] ?? ""
        guard let library = dlopen(root + "/usr/lib/libAccessibility.dylib", RTLD_NOW)
            ?? dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW) else { return "no libAccessibility under “\(root)”" }
        typealias Setter = @convention(c) (Int32) -> Void
        typealias Getter = @convention(c) () -> Int32
        guard let set = dlsym(library, "_AXSSetAutomationEnabled") else { return "no _AXSSetAutomationEnabled" }
        unsafeBitCast(set, to: Setter.self)(1)
        guard let get = dlsym(library, "_AXSAutomationEnabled") else { return "set, and no _AXSAutomationEnabled to read it back" }
        return unsafeBitCast(get, to: Getter.self)() != 0 ? "automation on" : "automation still off after setting it"
    }()
}

/// WCAG 2.x contrast, the formula contrast-check.py runs.
private enum Contrast {
    static func luminance(_ rgb: UInt32) -> Double {
        func lin(_ c: UInt32) -> Double {
            let v = Double(c) / 255
            return v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * lin(rgb >> 16 & 0xff) + 0.7152 * lin(rgb >> 8 & 0xff) + 0.0722 * lin(rgb & 0xff)
    }

    static func ratio(_ a: UInt32, _ b: UInt32) -> Double {
        let (hi, lo) = (max(luminance(a), luminance(b)), min(luminance(a), luminance(b)))
        return (hi + 0.05) / (lo + 0.05)
    }

    static func hex(_ rgb: UInt32) -> String { String(format: "%06x", rgb) }
}

private extension UIUserInterfaceStyle {
    var name: String { self == .dark ? "dark" : "light" }
}
