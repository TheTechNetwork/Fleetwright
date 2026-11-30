// A Swift file that draws something says where the drawing comes from.
//
// WHAT THIS IS ABOUT. The session's page was rewritten, header comment and
// all, and the rewrite began at the comment: the `import SwiftUI` above it
// went with the old header. Nothing here compiles Swift, so every check on
// this machine passed, and the first thing to notice was the iOS build
// fifteen minutes later, with a hundred errors that all said the same thing
// ("cannot find type 'View' in scope") about a file with nothing wrong in it
// but its first line.
//
// WHAT IT CHECKS. Each file on its own, not `iosSources()`: an import is
// scoped to its file, and one file's import does not cover the next. A file
// that names `some View`, a `View` conformance or a SwiftUI property wrapper
// has a line that is exactly `import SwiftUI`.
//
// WHAT IT CANNOT SEE. Any other missing import (UIKit, AppIntents), and any
// other reason a file will not build. It is the one line a rewrite of a file's
// header is most likely to take with it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../apps/ios/Fleetwright/', import.meta.url);

/** What only SwiftUI supplies, as this app writes it. */
const DRAWS = /\bsome View\b|:\s*View\s*\{|@State\b|@ViewBuilder\b|@Environment\(/;

test('iOS: a file that draws a view imports SwiftUI', () => {
  const missing = readdirSync(DIR)
    .filter((name) => name.endsWith('.swift'))
    .filter((name) => {
      const src = readFileSync(new URL(name, DIR), 'utf8');
      return DRAWS.test(src) && !/^import SwiftUI$/m.test(src);
    });
  assert.deepEqual(missing, [], 'these files use SwiftUI and do not import it');
});
