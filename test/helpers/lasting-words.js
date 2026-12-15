// THE WORDS OF A LASTING MACHINE, once, for both phones (docs/hypervisors.md,
// "A lasting machine"). Each phone keeps them in one table (`LastingWords`
// in LastingMachineSheet.swift and LastingMachine.kt); the two in-apps tests
// read that table's string literals and hold each phone to this list, so the
// two say the same thing without either test reading the other phone.
//
// An interpolation is `{}`: Swift's `\(x)` and Kotlin's `$x` or `${x}` are
// the same hole. Codes and the words a sentence is chosen by are here too,
// because a table that matched on a different code would say the right
// sentence at the wrong time.

export const LASTING_WORDS = Object.freeze([
  'Lasting machines',
  'Make a lasting machine',
  'None yet. A lasting machine joins the fleet like a machine you set up yourself, can run microVMs, and stays until you remove it.',
  'How to turn it on',
  'Set it up again to check',
  'its node',
  'The machine managing it',
  'nested_off',
  'Nested virtualization is off at {}, so a machine here couldn’t run microVMs.',
  'nested_unknown',
  'proxmox',
  'This cluster was set up before Fleetwright checked for nested virtualization.',
  'Xen Orchestra didn’t say whether this pool’s hosts have hardware virtualization.',
  'no_hvm',
  'A host in this pool has no hardware virtualization, so a machine here couldn’t run microVMs.',
  'outdated',
  '{} needs updating before it can make lasting machines.',
  'unreachable',
  'Can’t see this hypervisor right now: no machine managing it reached it on its last look.',
  'no_image',
  'There is no machine image here to make one from. Set it up again to build one.',
  '{} CPUs',
  '{} GB',
  '{} GB disk',
  ' · ',
  'edge',
  'Behind the edge router',
  'fence',
  'Behind the cluster’s firewall',
  'Fenced from the machines beside it',
  'chosen',
  'On {}',
  'Joining',
  'Didn’t join, and its join token has run out. Delete it and make it again.',
  'Not in the fleet',
  'Delete',
  'Delete {}?',
  'This deletes its VM on {}, disk and all, and takes it out of the fleet. Any session on it ends. This can’t be undone.',
  'Cancel',
  'New lasting machine',
  'Name',
  'Its name in the fleet and its host name: lowercase letters, digits and dashes.',
  'Lowercase letters, digits and dashes, up to 31, not starting or ending with a dash, and not starting holder-, vm- or gha-.',
  'Image',
  'CPUs',
  'Memory',
  'Disk',
  'The disk is the image’s {} GB. Set the cluster up again to choose a larger one.',
  'The disk is the image’s own size. Set the cluster up again to choose a larger one.',
  'Network',
  'Reaches the internet and nothing private',
  'It uses the node’s own CPU type, so it can’t move live to a node with a different CPU.',
  'Experimental on XCP-ng: nested virtualization may not work, and it can’t move live to another host. Whether it can run microVMs shows once it joins.',
  'It stays until you remove it, and uses this hypervisor’s CPU, memory and disk the whole time.',
  'Make it',
  'Make {}',
  'Making…',
  'Nested virtualization',
  'Run these in the node’s Shell, then restart the node. Every VM on it stops while it restarts, this cluster’s own machine and edge router included. Then set the cluster up again, which measures it again.',
  'amd',
  'kvm_amd',
  'kvm_intel',
  'echo \\"options {} nested=1\\" > /etc/modprobe.d/fleetwright-nested.conf',
  'grep -r nested /etc/modprobe.d',
  'cat /sys/module/{}/parameters/nested',
  'The second command shows any other file that turns it off. The last should print Y after the restart.',
  'Lasting machine',
  'Proxmox VE',
  'Xen Orchestra',
  'On {} at {}, and stays until you remove it.',
  'Delete this machine',
  'Its VM on {} stays; delete it from that hypervisor’s page.',
  'MicroVMs',
  'Can run them',
  'Can’t run them',
  'Not checked yet',
  'no_cpu',
  'The hypervisor doesn’t pass virtualization through to this machine.',
  'no_module',
  'Its kernel has no KVM.',
  'no_access',
  'Fleetwright can’t open /dev/kvm here. Update Fleetwright on it, or run: sudo usermod -aG kvm fleetwright, then restart it.',
  'no_vm',
  'KVM is there but refused to start a virtual machine.',
  'platform',
  'A Mac has no KVM.',
]);

/**
 * The body of the first `{ … }` block after `opener` in `src`, or ''. Braces
 * inside string literals are skipped, so a sentence with one cannot end it.
 * @param {string} src @param {string} opener
 */
export function blockAfter(src, opener) {
  const at = src.indexOf(opener);
  if (at < 0) return '';
  const open = src.indexOf('{', at + opener.length);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (c === '"') {
      for (i += 1; i < src.length && src[i] !== '"'; i += 1) if (src[i] === '\\') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '{') depth += 1;
    if (c === '}' && (depth -= 1) === 0) return src.slice(open + 1, i);
  }
  return '';
}

/**
 * Every string literal in a Swift or Kotlin block, comments skipped, each
 * interpolation made `{}`. An interpolation's own code (`\(x)`, `${x}`) is
 * not read for literals: the tables keep none there.
 * @param {string} src
 */
export function literals(src) {
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c !== '"') continue;
    let text = '';
    for (i += 1; i < src.length && src[i] !== '"'; i += 1) {
      const d = src[i];
      if (d === '\\' && src[i + 1] === '(') {
        // Swift: \( … ), to its matching parenthesis.
        let depth = 0;
        for (i += 1; i < src.length; i += 1) {
          if (src[i] === '(') depth += 1;
          if (src[i] === ')' && (depth -= 1) === 0) break;
        }
        text += '{}';
      } else if (d === '\\') {
        text += d + src[i + 1];
        i += 1;
      } else if (d === '$' && src[i + 1] === '{') {
        i = src.indexOf('}', i);
        text += '{}';
      } else if (d === '$' && /[A-Za-z_]/.test(src[i + 1] ?? '')) {
        while (/[A-Za-z0-9_]/.test(src[i + 1] ?? '')) i += 1;
        text += '{}';
      } else {
        text += d;
      }
    }
    out.push(text);
  }
  return out;
}
