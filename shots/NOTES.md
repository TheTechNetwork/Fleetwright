# UI photographs: claude/intelligent-cori-0sfasc-ui-apps

- Commit photographed: 417d504b161e76da82b9fb32bd59bdb9f7728a30
- Simulator: iPhone 18 Pro, iOS 27.2 (24B8117). Built with Xcode 27.2 (27B52), Debug, CODE_SIGNING_ALLOWED=NO
- Fleet: the public demo fleet (`-fleetwright-demo`)
- Local patch, NOT committed to the app branch: `local-patch.diff`. It adds `-fleetwright-open` and `-fleetwright-ask`, plus one line explained below.

## Two things to know first

1. **`-fleetwright-demo` shows an empty fleet in an unsigned simulator build.** `FleetwrightApp.init` writes the demo credential through `Settings.credential`, whose `didSet` stores it in the Keychain. A `CODE_SIGNING_ALLOWED=NO` simulator build cannot write to the Keychain, so on the next read the credential is empty. The app then has the demo URL but no credential: You shows "Sign in with Apple", and Sessions shows "Asking which machines report" and "No sessions". `scripts/ios-screenshots.sh` builds the same unsigned way, so its store screenshots probably come out empty too. For these photos the patch makes `Settings.init` fall back to the demo constant when the Keychain read returns nothing and `-fleetwright-demo` is set (Fleet.swift, around line 4241).
2. **A notification-permission alert is in every photo.** `xcrun simctl privacy … grant notifications` failed with "Failed to create TCC authorization record / Operation not permitted". Nobody ever answers the alert, so it comes back on every launch and covers the middle of every screen. Unlike the status bar, nothing in the screenshot mode suppresses it.

## Pictures

**01-sessions.png (dark).** The Sessions list with the demo loaded: the summary card "Nothing needs you · 1 session running · 2 machines healthy" and the rows "payments API migration (Working · demo-workshop)", a waiting row and a stopped row. The notification alert covers the lower two rows. **Every row has two chevrons**: a small ">" right after the text and a second ">" at the far right edge, slightly lower. It looks like a NavigationLink disclosure indicator added on top of a hand-drawn one. The tab bar is shown, which is correct.

**02-sessions-asking.png (dark).** With `-fleetwright-ask`, the summary card changes to "One session is waiting for you" (amber border), and the question card for "flaky integration test" sits as its own bordered block above the other rows. The alert covers the question and its options, so their layout cannot be judged from this photo. The card's title "flaky integration test ›" also has its own inline chevron as well as one at the right edge, the same double chevron as the rows. The double chevrons on "payments API migration" and "docs sweep" are clearly visible here.

**03-page-working.png (dark).** The page for cc-brave-otter: header "Working", the name in monospace, "on demo-workshop · work", and an "On its screen / Live" block showing `npm test` output. The tab bar is correctly hidden. The alert covers the action row ("Fi… …op" shows at the edges, presumably Files … Stop). Below that the page is empty to the bottom with no pinned panel, which is reasonable for a working session.

**04-page-asking.png (dark).** The page for cc-merry-grouse: amber "Waiting for you", and the question card is pinned at the bottom with "Resume this session from a summary, or in full?" and numbered options 1 "Resume from summary" and 2 "Resume full session". The question stays after the page's own reload, so the patch holds. **Contradiction:** the header says "Waiting for you" while "On its screen" says "Not running.", which a person will read as broken. A full-width separator line sits above the pinned panel, with a large empty gap between the actions row (Files, Output, Forget) and the panel. The tab bar is correctly hidden.

**05-page-stopped.png (dark).** The page for cc-quiet-heron: "Stopped · can be resumed", "on demo-attic · work", "Not running.", Files / Output / Forget, and a pinned "Resume" button at the bottom. The Resume button is grey text on a dark-grey fill, so it reads as disabled even though resuming is the action this page offers. The same full-width separator line and big empty gap appear above the pinned panel. The tab bar is correctly hidden.

**06-machines.png (dark).** Machines: demo-workshop and demo-attic, both "healthy · version not reported", then an "Add a machine" card that the alert mostly covers. The machine names are in monospace while the session titles on the other tab are in the proportional font. "version not reported" on every demo machine looks like a fault on a demo meant to look healthy. The row separator between the two machines is inset and there is none below the last row, which is fine. The tab bar is shown.

**07-sessions-asking-light.png (light).** Same as 02 in light mode. Text is readable: dark text on light grey, with the amber border on the summary and question cards. The double chevrons on every row are just as visible. The alert again covers the question card.

**08-page-asking-light.png (light).** Same as 04 in light mode. The amber "Waiting for you" title is dark enough to read. The question card's numbered options sit on pale-grey pills with light borders that are faint but readable. The same "Waiting for you" vs "Not running." contradiction, separator line and empty gap above the pinned panel appear as in dark.
