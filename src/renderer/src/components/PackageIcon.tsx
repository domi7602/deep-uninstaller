import { useEffect, useState } from 'react'
import { AppWindow, LibraryBig, Package } from 'lucide-react'
import type { InstalledPackage } from '@shared/types'

export default function PackageIcon({
  pkg,
  size = 'md'
}: {
  pkg: Pick<InstalledPackage, 'kind' | 'iconUrl'>
  size?: 'md' | 'lg'
}) {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [pkg.iconUrl])

  const iconSize = size === 'lg' ? 24 : 18
  const showImage = Boolean(pkg.iconUrl) && !failed

  return (
    <div className={`package-icon ${size} ${showImage ? 'has-image' : pkg.kind}`}>
      {showImage ? (
        <img
          src={pkg.iconUrl}
          alt=""
          className="app-icon-img"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : pkg.kind === 'application' ? (
        <AppWindow size={iconSize} />
      ) : pkg.kind === 'library' ? (
        <LibraryBig size={iconSize} />
      ) : (
        <Package size={iconSize} />
      )}
    </div>
  )
}
