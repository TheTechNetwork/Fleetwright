import SwiftUI

/// A calm thing in a list: a mark, the name a person recognises, and one quiet
/// line that leads with its state in words. It opens its page and carries no
/// buttons.
///
/// WHY THIS EXISTS. Every session was the same tall card with its own Stop and
/// Remote Control, and every machine was a card the same way, so a calm fleet
/// of eight was eight control panels and the one session asking a question
/// differed from the rest only by a ring. docs/design-system.md already said
/// the opposite (calm recedes, trouble comes forward, one card at a time wears
/// a tone) and the lists did not do it.
///
/// THE RULE, the same on the console and both phones: a card means something
/// is asking. Everything else is one of these, on the page's own ground, with
/// no fill, no shadow and no ring. The Sessions list draws its calm sessions
/// with it and the Machines list its calm machines, so the two lists read as
/// one product and a row that looks different means something is different.
///
/// The shape, held equal with Android's `ListRow` (Rows.kt):
///
///     [mark]  Name a person recognises                        ›
///             State in words · where · how long
///
/// - The mark is an SF Symbol in a column 22 wide, in the tone. It is a shape,
///   so the state is never colour alone; VoiceOver does not read it.
/// - The state words come first on line two and wear the tone; the rest is
///   `inkDim`. The tone only ever agrees with the words.
/// - At least 60pt tall, which is over the 44pt floor for anything tappable,
///   and the whole row is the target, read as one label: name, state, rest.
/// - A mark or a word that changes moves rather than swaps: the symbol becomes
///   the next symbol and the words crossfade (docs/design-system.md, Motion).
///   Both are crossfades, so Reduce Motion keeps them.
///
/// Two ways in: a destination pushed by a NavigationLink, which is what a list
/// in a NavigationStack wants, or an action, for a list whose pages are opened
/// some other way.
struct ListRow<Destination: View>: View {
    let mark: String
    let tone: Color
    let name: String
    let monospacedName: Bool
    let state: String
    let rest: String
    let spoken: String?
    private let destination: (() -> Destination)?
    private let action: (() -> Void)?

    /// A row that pushes `destination`.
    ///
    /// - Parameters:
    ///   - mark: an SF Symbol name.
    ///   - tone: the mark's and the state words' colour, from Design.Palette.
    ///   - monospacedName: true for a name that is an identifier (a host id).
    ///   - state: the state in words; it leads line two.
    ///   - rest: the rest of line two, already joined with " · ", or empty.
    ///   - spoken: what VoiceOver reads; name, state and rest when nil.
    init(mark: String, tone: Color, name: String, monospacedName: Bool = false,
         state: String, rest: String, spoken: String? = nil,
         @ViewBuilder destination: @escaping () -> Destination) {
        self.mark = mark
        self.tone = tone
        self.name = name
        self.monospacedName = monospacedName
        self.state = state
        self.rest = rest
        self.spoken = spoken
        self.destination = destination
        self.action = nil
    }

    var body: some View {
        Group {
            if let destination {
                NavigationLink { destination() } label: { content }
            } else {
                Button { action?() } label: { content }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(spoken ?? [name, state, rest].filter { !$0.isEmpty }.joined(separator: ", ")))
    }

    private var content: some View {
        HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
            Image(systemName: mark)
                // The symbol becomes the next one rather than being swapped
                // for it: a play mark turning into a bubble is the news.
                .contentTransition(.symbolEffect(.replace))
                .fleetType(.body)
                .foregroundStyle(tone)
                .frame(width: 22, alignment: .leading)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                Text(name)
                    .fleetType(monospacedName ? rowNameMono : .bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    // The words crossfade into the next ones.
                    Text(state)
                        .contentTransition(.opacity)
                        .foregroundStyle(tone)
                        .layoutPriority(1)
                    if !rest.isEmpty {
                        Text(" · \(rest)")
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                }
                .fleetType(.micro)
                .lineLimit(1)
                .truncationMode(.tail)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .fleetType(.micro)
                .foregroundStyle(Design.Palette.inkDim)
                .accessibilityHidden(true)
        }
        .padding(.vertical, Design.Space.insideTight)
        .frame(minHeight: 60)
        .contentShape(Rectangle())
        .animation(Design.Motion.change, value: state)
        .animation(Design.Motion.change, value: mark)
    }
}

extension ListRow where Destination == EmptyView {
    /// A row that runs `action` when tapped, for a page opened some other way
    /// than a push.
    init(mark: String, tone: Color, name: String, monospacedName: Bool = false,
         state: String, rest: String, spoken: String? = nil,
         action: @escaping () -> Void) {
        self.mark = mark
        self.tone = tone
        self.name = name
        self.monospacedName = monospacedName
        self.state = state
        self.rest = rest
        self.spoken = spoken
        self.destination = nil
        self.action = action
    }
}

/// The name in a row when it is an identifier: the body size and weight, in
/// the monospaced face. Built from the scale's own numbers rather than added
/// to it, so it is not a new token.
private let rowNameMono = Design.Role(size: Design.Text.body, weight: .semibold, tracking: 0,
                                      design: .monospaced, relativeTo: .body)

/// The line between two rows, and never above the first or below the last.
///
/// THIS IS THE LIST'S SEPARATOR, NOT A CARD BORDER. docs/design-system.md says
/// cards have no borders and that stays true: a row is not a card, it sits on
/// the page's ground with nothing around it, and a run of rows with no line
/// between them reads as one block of text. One hairline in the palette's ring
/// colour, the same one a card's edge is drawn in, so it is the quietest line
/// the palette has.
struct RowHairline: View {
    var body: some View {
        Rectangle()
            .fill(Design.Palette.ring)
            .frame(height: 1)
            .accessibilityHidden(true)
    }
}
