import type { DesktopApi } from '@shared/types'

declare global {
  interface Window {
    packageUninstaller: DesktopApi
  }
}

export {}
