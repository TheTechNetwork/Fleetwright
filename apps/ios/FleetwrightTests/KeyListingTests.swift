import XCTest

@testable import Fleetwright

/// Whether this phone's key is listed, as You › GitHub says it, and why
/// turning operator access on stopped (DeviceSigning.swift, `KeyListing`).
///
/// WHAT IS PINNED: a key this phone has listed is said as listed, whatever a
/// later attempt said; one refused is said with the vault's own sentence
/// after the lead, never in place of it; one never tried is not yet; and a
/// grant stopped by a listing with no reason still says why. Android's
/// KeyListingTest.kt pins the same, and test/helpers/key-listing-words.js
/// holds the two phones to the same words.
final class KeyListingTests: XCTestCase {

    private let notADevice = "That GitHub token is not one this phone signed in for through the fleet, so it opens no vault. If this phone signed in to GitHub before the fleet checked for that, sign out of GitHub under You › GitHub on this phone and sign in again."

    func testTheLineIsListedRefusedWithTheVaultsReasonOrNotYet() {
        XCTAssertEqual(KeyListing.line(listed: true, refusal: nil), KeyListing.listed)
        // A later attempt refused does not unlist a key the minter took.
        XCTAssertEqual(KeyListing.line(listed: true, refusal: notADevice), KeyListing.listed)
        XCTAssertEqual(KeyListing.line(listed: false, refusal: notADevice), "\(KeyListing.refusedLead) \(notADevice)")
        XCTAssertEqual(KeyListing.line(listed: false, refusal: nil), KeyListing.notYet)
        XCTAssertEqual(KeyListing.line(listed: false, refusal: " "), KeyListing.notYet)
    }

    func testAGrantStoppedByListingSaysTheVaultsReasonOrThatItDidNotAnswer() {
        XCTAssertEqual(KeyListing.grantStopped(notADevice), "\(KeyListing.grantLead) \(notADevice)")
        XCTAssertEqual(KeyListing.grantStopped(nil), "\(KeyListing.grantLead) \(KeyListing.noAnswer)")
    }
}
