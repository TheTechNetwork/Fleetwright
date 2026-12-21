import SwiftUI
import UIKit
import XCTest

@testable import Fleetwright

/// NEW SESSION'S CHECKPOINTS SECTION, AS A PERSON MEETS IT (protocol 35,
/// docs/checkpoints.md): drawn by the app's own view at the largest text iOS
/// has (accessibility 5) and at the default, in light and in dark.
///
/// WHAT IT PROVES THAT CheckpointTests DOES NOT. CheckpointTests runs the
/// rules and the words against the table both phones share. It draws
/// nothing, so it cannot say that the switch says what it is to VoiceOver,
/// that it and the Branch row are 44pt or more, or that the sentences a
/// choice brings are on the screen.
///
/// WHAT IT FOUND THE FIRST TIME IT RAN, in CI: the Branch field was 22pt
/// tall at the default text. The row was 44, and a row does not pass a tap
/// on to its field, so the thing to hit was half the size this repository
/// asks for. Fixed with it (Checkpoints.swift), not by measuring the row. These host the real section in a form
/// in a window of this app (EgressScreensTests' `Screen`) and read what
/// VoiceOver reads and what a finger gets. Android proves the same with
/// Robolectric (CheckpointScreenTest).
///
/// WHAT IT DOES NOT PROVE. A label is the whole string whatever is drawn,
/// so these do not tell a sentence that wraps from one that is cut. The
/// colours are the palette's own, checked against the page by
/// test/design-tokens.test.js and by hand with contrast-check.py, not read
/// here from pixels.
final class CheckpointScreenTests: XCTestCase {

    // MARK: - the section, as a person meets it

    /// The section in a form, holding its own choices as New session does.
    private struct Hosted: View {
        @State var every: Int
        @State var branch: String
        @State var allowPublic: Bool
        var body: some View {
            Form {
                CheckpointStartSection(offer: .drawn, every: $every, branch: $branch, allowPublic: $allowPublic)
            }
        }
    }

    /// Off, it is one row and nothing else: no field, no switch, and no
    /// sentence about a branch nobody was asked for.
    @MainActor
    func testOffItDrawsNoFieldNoSwitchAndNoBranchSentence() async throws {
        let screen = try await Screen(Hosted(every: 0, branch: "", allowPublic: false), size: .large, style: .light, tall: false)
        defer { screen.close() }
        XCTAssertNotNil(screen.element { $0.label.contains(Checkpoints.pickerLabel) }, "no Checkpoint row. On screen: \(screen.labels)")
        XCTAssertNil(screen.element { $0.label.contains(Checkpoints.publicToggle) }, "the switch is drawn while checkpoints are off")
        XCTAssertNil(screen.element { $0.label.contains(Checkpoints.nameOne) }, "a branch is asked for while checkpoints are off")
    }

    /// On, at the largest text and at the default, in both themes: the
    /// switch says what it is to VoiceOver and is 44pt or more, the field
    /// has its name, the missing branch is said in words, and the sentence
    /// under the switch says a public repository is refused.
    @MainActor
    func testOnItNamesItsFieldAndItsSwitchAndSaysAPublicRepositoryIsRefused() async throws {
        for size in [UIContentSizeCategory.large, .accessibilityExtraExtraExtraLarge] {
            for style in [UIUserInterfaceStyle.light, .dark] {
                let screen = try await Screen(Hosted(every: 15, branch: "", allowPublic: false), size: size, style: style)
                defer { screen.close() }
                let on = "\(size == .large ? "default" : "largest") text, \(style == .dark ? "dark" : "light")"
                let toggle = try XCTUnwrap(screen.element { $0.label.contains(Checkpoints.publicToggle) },
                                           "\(on): no switch. On screen: \(screen.labels)")
                XCTAssertGreaterThanOrEqual(toggle.frame.height, 44, "\(on): the switch is \(toggle.frame.height)pt tall")
                // THE ONE THING NAMED BRANCH, so what is measured is what a
                // person meets and not the taller of two: the row is the
                // element VoiceOver types into, and a tap anywhere in it
                // puts the cursor in the field. This found the field 22pt
                // tall at the default text in a row that was 44.
                let named = screen.elements.filter { $0.label.contains(Checkpoints.branchLabel) }
                XCTAssertEqual(named.count, 1, "\(on): \(named.count) things are named Branch: \(named.map(\.label))")
                let field = try XCTUnwrap(named.first, "\(on): nothing names the Branch field. On screen: \(screen.labels)")
                XCTAssertGreaterThanOrEqual(field.frame.height, 44, "\(on): the Branch row is \(field.frame.height)pt tall")
                XCTAssertNotNil(screen.element { $0.label.contains(Checkpoints.nameOne) }, "\(on): a missing branch is not said. On screen: \(screen.labels)")
                XCTAssertNotNil(screen.element { $0.label.contains(Checkpoints.publicOff) }, "\(on): nothing says a public repository is refused. On screen: \(screen.labels)")
                XCTAssertNil(screen.element { $0.label.contains(Checkpoints.publicOn) })
            }
        }
    }

    /// With the switch on, the sentence says who can read what is pushed,
    /// and with a branch named nothing asks for one.
    @MainActor
    func testWithTheSwitchOnItSaysAnyoneCanReadWhatIsPushed() async throws {
        let screen = try await Screen(Hosted(every: 15, branch: "cloud-work", allowPublic: true),
                                      size: .accessibilityExtraExtraExtraLarge, style: .light)
        defer { screen.close() }
        XCTAssertNotNil(screen.element { $0.label.contains(Checkpoints.publicOn) }, "nothing says anyone can read it. On screen: \(screen.labels)")
        XCTAssertNil(screen.element { $0.label.contains(Checkpoints.publicOff) })
        XCTAssertNil(screen.element { $0.label.contains(Checkpoints.nameOne) }, "a branch is asked for though one is named")
    }
}
