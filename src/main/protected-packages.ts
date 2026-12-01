import type { PackageSource } from '../shared/types'

const protectedNames = new Set([
  'apt',
  'apt-get',
  'aptitude',
  'dpkg',
  'pkexec',
  'sudo',
  'polkitd',
  'policykit-1',
  'systemd',
  'systemd-sysv',
  'udev',
  'dbus',
  'dbus-daemon',
  'dbus-user-session',
  'bash',
  'dash',
  'coreutils',
  'util-linux',
  'mount',
  'e2fsprogs',
  'procps',
  'kmod',
  'iproute2',
  'netbase',
  'network-manager',
  'ca-certificates',
  'gpg',
  'gnupg',
  'login',
  'passwd',
  'init',
  'initramfs-tools',
  'linux-firmware',
  'grub-common',
  'grub-pc',
  'grub-efi-amd64',
  'grub-efi-amd64-signed',
  'shim-signed',
  'xorg',
  'xserver-xorg',
  'xserver-xorg-core',
  'lightdm',
  'slick-greeter',
  'cinnamon',
  'cinnamon-session',
  'cinnamon-control-center',
  'mintupdate',
  'mintsources',
  'mintinstall',
  'linuxmint-keyring',
  'ubuntu-desktop',
  'linuxmint-desktop',
  'snapd',
  'flatpak',
  'core',
  'bare'
])

const protectedPrefixes = [
  'linux-image-',
  'linux-headers-',
  'linux-modules-',
  'linux-generic',
  'linux-virtual',
  'grub-',
  'systemd-',
  'cinnamon-',
  'xserver-xorg-'
]

export function basePackageName(name: string): string {
  return name.split(':')[0]
}

export function isProtectedPackage(
  name: string,
  source: PackageSource,
  essential: boolean,
  priority?: string
): boolean {
  const base = basePackageName(name)
  if (source !== 'apt') {
    return protectedNames.has(base) || /^(core\d*|gnome-\d+-\d+|kde-frameworks-\d+)$/.test(base)
  }
  if (essential || priority === 'required') return true
  if (protectedNames.has(base)) return true
  return protectedPrefixes.some((prefix) => base.startsWith(prefix))
}

export function validatePackageName(source: PackageSource, name: string): boolean {
  if (!name || name.length > 214 || name.startsWith('-')) return false
  if (source === 'apt') {
    return /^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$/.test(name)
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}

export function parsePackageId(id: string): { source: PackageSource; name: string } | null {
  const separator = id.indexOf(':')
  if (separator <= 0) return null
  const source = id.slice(0, separator)
  const name = id.slice(separator + 1)
  if (source !== 'apt' && source !== 'flatpak' && source !== 'snap') return null
  if (!validatePackageName(source, name)) return null
  return { source, name }
}
