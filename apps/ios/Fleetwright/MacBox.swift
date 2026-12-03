import Foundation

/// The words a Mac's page says, from the macOS box contract.
///
/// A PERMANENT FLEETWRIGHT BOX ON A MAC has no sandbox (podman on a Mac is a
/// Linux machine of its own, with no Xcode in it), takes no system upgrade
/// from the fleet (its updates are installed on the Mac itself) and no reboot
/// (FileVault leaves a Mac at its unlock screen until somebody is there). The
/// box says so in its health (`platform`, Fleet.HostHealth.Platform), and
/// the coordinator refuses a reboot or an upgrade it would refuse anyway,
/// unsent (`platform_unavailable`).
///
/// SO A MAC'S PAGE SAYS IT, IN PLACE OF THE CONTROL. Before this, a grant
/// the Mac reports off drew "To turn it on, run this on the machine:" and a
/// `sudo fleetwright grant` line, which on a Mac turns on nothing: a dead
/// end with a command in it. A box that says nothing about its platform, or
/// says it is Linux, is drawn exactly as before (C-5).
///
/// THE SAME WORDS AS ANDROID, every one of them, from the contract;
/// test/mac-box-ios-in-apps.test.js reads them here, and its Android
/// counterpart holds the two phones equal.
enum MacWords {
    /// The machine page's line about who can start work on a Mac. Calm, not
    /// a fault: the Mac is doing what it is, and nothing set on it changes
    /// that, so there is no fix to name (scheduler.js NOT_CONTAINED,
    /// `platform`).
    static let noSandbox = "This Mac runs sessions without a sandbox, so only its admins can start them here."

    /// The System upgrades row and the Reboot row on a Mac, in place of
    /// On or Off and the line that turns a grant on.
    static let notOnMacOS = "Not available on macOS."

    /// Add a machine: which machines can be added, said before the pairing
    /// code is made. THE ACCOUNT: the install shown below says "as root",
    /// which is right on Linux and wrong on a Mac, where pasted into a root
    /// shell it makes the machine's service run as root. An ADMINISTRATOR
    /// account, because a standard one cannot sudo: a Mac meant to run as a
    /// separate standard account is installed by an administrator naming it,
    /// in Account on the machine below (RunAs), which the line then carries
    /// as FLEETWRIGHT_USER.
    ///
    /// HOMEBREW IS NO LONGER A STEP FIRST. The installer offers to install it
    /// on a Mac that has none, with a person at the keyboard, as the
    /// administrator and never as root, from a copy pinned and checked
    /// against its digest (install.sh, offer_homebrew). That is only true
    /// once the installer that offers it is in a release, which is why the
    /// sentence changes in the same round as the installer.
    static let addMachine = "Linux or macOS. On a Mac, run it from an administrator account, not a root shell. It installs Homebrew if the Mac has none."
}
