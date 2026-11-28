import type { PackageSource } from '../shared/types'

const standardPackages = new Set([
  'firefox',
  'thunderbird',
  'libreoffice',
  'rhythmbox',
  'pix',
  'xed',
  'xreader',
  'xviewer',
  'nemo',
  'file-roller',
  'celluloid',
  'hypnotix',
  'warpinator',
  'webapp-manager',
  'sticky',
  'gnome-calculator',
  'gnome-screenshot',
  'gnome-system-monitor',
  'gnome-disk-utility',
  'baobab',
  'mintinstall',
  'mintsources',
  'mintupdate',
  'mintwelcome',
  'mintdrivers',
  'gdebi'
])

const standardPrefixes = [
  'libreoffice-',
  'firefox-locale-',
  'thunderbird-locale-',
  'rhythmbox-',
  'pix-',
  'xed-',
  'xreader-',
  'xviewer-',
  'nemo-'
]

export function isMintStandardPackage(name: string, source: PackageSource): boolean {
  if (source !== 'apt') return false
  const base = name.split(':')[0]
  return standardPackages.has(base) || standardPrefixes.some((prefix) => base.startsWith(prefix))
}
