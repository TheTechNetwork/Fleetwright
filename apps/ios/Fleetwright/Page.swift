import SwiftUI

// ONE DESIGN FOR EVERY PAGE. docs/design-system.md, "Every page is one of
// three kinds".
//
// Asked for, after the Sessions list, the Machines list and a session's page
// were rebuilt and the other screens were not: "all pages need to be on same
// design cant have multiple design". The others were the platform's grouped
// Form, every row a cell filled with the card colour, so a settings page was a
// column of cards and a list of devices was another, beside lists of rows on
// the page's ground. These are the pieces every page is now built from:
//
//   fleetPage()       a Form or List whose rows sit on the page's ground with
//                     one hairline between them, as ListRow's lists do
//   SectionHead       a section's heading, the scale's section role
//   .fleetPrimary     the one filled button on a page: its next step
//   .fleetQuiet       every other button: words in the accent, or in `bad`
//                     for a destructive one, 44pt tall
//   fleetField()      a text field's ground, so it still reads as a field
//                     once its row has no fill of its own
//
// A card is still only for something asking (ListRow's header says which).

extension View {
    /// A Form or a List as a page of the design: the page's own ground, rows
    /// on it with no fill, and the ring's hairline between them.
    ///
    /// It replaces `.listRowBackground(Design.Palette.card)`, which made every
    /// row of every settings page a card. Applied to the container, as that
    /// was: these are row modifiers SwiftUI carries down to the rows.
    func fleetPage() -> some View {
        self
            .scrollContentBackground(.hidden)
            .background(Design.Palette.bg)
            .listRowBackground(Color.clear)
            .listRowSeparatorTint(Design.Palette.ring)
    }

    /// A text field's ground: the `inner` surface at the row radius. A field
    /// in a row with no fill was a line of placeholder text with nothing to
    /// say it could be typed in.
    func fleetField() -> some View {
        self
            .padding(.horizontal, Design.Space.insideTight)
            .frame(minHeight: 44)
            .background(Design.Palette.inner, in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous))
    }
}

/// A section's heading: the scale's section role in ink, as written. One
/// view, because fourteen screens each declared their own copy.
struct SectionHead: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .fleetType(.section)
            .foregroundStyle(Design.Palette.ink)
            .textCase(nil)
    }
}

/// The one filled button on a page: the brand blue at the row radius, white
/// words, 44pt whatever the type size, and the whole width is the target.
///
/// THE BRAND BLUE, FILLED, WITH WHITE WORDS. It began as the dock's button on
/// a session's page, where ink on the `inner` surface (1.13:1 from the page)
/// read as switched off in the first picture of it on a phone. `accentDeep` is
/// the colour docs/design-system.md keeps for a fill. White on it is 5.20:1 in
/// both themes; the fill against the ground is 3.74:1 in dark and 4.89:1 in
/// light. One per page, for its next step: two filled buttons is a page that
/// has not said which one it means.
struct PrimaryButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, pressed: configuration.isPressed)
    }

    /// A view of its own because a style cannot read the environment, and a
    /// custom style does not dim itself when the button is disabled: this one
    /// does, while an action is in flight.
    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let pressed: Bool
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            label
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.onAccent)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Design.Palette.accentDeep,
                            in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous))
                .opacity(!enabled ? 0.5 : pressed ? 0.8 : 1)
        }
    }
}

/// Every other button: its words in the accent, which means "you can tap
/// this", or in `bad` when its role is destructive; no fill and no border,
/// and 44pt of target. The platform's bordered and prominent styles drew a
/// second and a third kind of button beside the design's.
struct QuietButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, pressed: configuration.isPressed, destructive: configuration.role == .destructive)
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let pressed: Bool
        let destructive: Bool
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            label
                .fleetType(.body)
                .foregroundStyle(destructive ? Design.Palette.bad : Design.Palette.accent)
                .frame(minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
                .opacity(!enabled ? 0.4 : pressed ? 0.6 : 1)
        }
    }
}

extension ButtonStyle where Self == PrimaryButton {
    /// The one filled button on a page.
    static var fleetPrimary: PrimaryButton { PrimaryButton() }
}

extension ButtonStyle where Self == QuietButton {
    /// Every other button.
    static var fleetQuiet: QuietButton { QuietButton() }
}
