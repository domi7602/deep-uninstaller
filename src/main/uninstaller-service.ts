import type {
  InstalledPackage,
  PackageListResult,
  RepositoryCandidate,
  UninstallPreview,
  UninstallProgress,
  UninstallRequest
} from '../shared/types'
import { commandExists, runSuccessful } from './command-runner'
import {
  aptPurgeArgs,
  executeAptClean,
  executeAptPurge,
  listPackages,
  runPreviewSimulation
} from './package-service'
import { basePackageName, isProtectedPackage, parsePackageId } from './protected-packages'
import { removeLeftovers, scanLeftovers } from './leftover-service'
import {
  invalidateRepositoryCache,
  removeRepositories,
  scanRepositories
} from './repository-service'

let cachedPackages: { data: PackageListResult; expiresAt: number } | undefined
let operationInProgress = false

export function isUninstallInProgress(): boolean {
  return operationInProgress
}

async function getPackages(): Promise<PackageListResult> {
  if (!cachedPackages || cachedPackages.expiresAt < Date.now()) {
    cachedPackages = { data: await listPackages(), expiresAt: Date.now() + 30_000 }
  }
  return cachedPackages.data
}

function validateIds(ids: string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 25) {
    throw new Error('Bitte wähle zwischen einem und 25 Paketen aus.')
  }
  const unique = [...new Set(ids)]
  for (const id of unique) {
    if (typeof id !== 'string' || !parsePackageId(id)) {
      throw new Error(`Ungültige Paketkennung: ${String(id)}`)
    }
  }
  return unique
}

export async function previewUninstall(packageIds: string[]): Promise<UninstallPreview> {
  const validIds = validateIds(packageIds)
  const packageList = await getPackages()
  const byId = new Map(packageList.packages.map((pkg) => [pkg.id, pkg]))
  const targets = validIds.map((id) => {
    const pkg = byId.get(id)
    if (!pkg) throw new Error(`Das Paket ${id} ist nicht mehr installiert.`)
    return pkg
  })

  const warnings: string[] = []
  const commands: string[] = []
  const removedPackages = new Set(targets.map((pkg) => pkg.name))
  let blocked = false

  const protectedTargets = targets.filter((pkg) => pkg.isProtected)
  if (protectedTargets.length > 0) {
    blocked = true
    warnings.push(
      `Geschützte Systempakete können nicht deinstalliert werden: ${protectedTargets
        .map((pkg) => pkg.name)
        .join(', ')}.`
    )
  }

  const aptTargets = targets.filter((pkg) => pkg.source === 'apt')
  if (aptTargets.length > 0) {
    const names = aptTargets.map((pkg) => pkg.name)
    try {
      const simulated = await runPreviewSimulation(names)
      for (const name of simulated) {
        removedPackages.add(name)
        const dependency = byId.get(`apt:${name}`)
        const protectedDependency =
          dependency?.isProtected ||
          isProtectedPackage(name, 'apt', dependency?.isEssential ?? false)
        if (protectedDependency) {
          blocked = true
          warnings.push(
            `Die Simulation würde das geschützte Paket ${name} entfernen. Der Vorgang wird abgebrochen.`
          )
        }
      }
    } catch (error) {
      blocked = true
      warnings.push(`APT-Simulation fehlgeschlagen: ${(error as Error).message}`)
    }
    commands.push(
      `pkexec env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get ${aptPurgeArgs(names).join(' ')}`
    )
    warnings.push(
      'Systemweite Konfigurationsdateien werden mit purge entfernt. Nicht mehr benötigte Abhängigkeiten werden automatisch bereinigt.'
    )
  }

  const flatpakTargets = targets.filter((pkg) => pkg.source === 'flatpak')
  if (flatpakTargets.length > 0) {
    commands.push(
      `/usr/bin/flatpak uninstall --delete-data -y ${flatpakTargets.map((pkg) => pkg.name).join(' ')}`
    )
    warnings.push('Flatpak löscht die Anwendung und ihre zugehörigen Benutzerdaten.')
  }

  const snapTargets = targets.filter((pkg) => pkg.source === 'snap')
  if (snapTargets.length > 0) {
    commands.push(
      `pkexec /usr/bin/snap remove --purge ${snapTargets.map((pkg) => pkg.name).join(' ')}`
    )
    warnings.push('Snap-Pakete werden einschließlich ihrer Daten und Snapshots entfernt.')
  }

  if (targets.some((pkg) => pkg.kind === 'system') && !blocked) {
    warnings.push('Mindestens ein ausgewähltes Paket ist kein erkennbarer Desktop-Eintrag. Bitte prüfe die Auswahl genau.')
  }

  const leftovers = blocked ? [] : await scanLeftovers(validIds, packageList.packages)
  if (leftovers.length > 0) {
    warnings.push(
      `${leftovers.length} mögliche Benutzerdatenverzeichnisse wurden gefunden. Diese werden nur nach ausdrücklicher Auswahl gelöscht.`
    )
  }

  let repositories: RepositoryCandidate[] = []
  if (!blocked && aptTargets.length > 0) {
    try {
      const scan = await scanRepositories({
        installedPackages: packageList.packages
          .filter((pkg) => pkg.source === 'apt')
          .map((pkg) => pkg.name)
      })
      const selectedNames = new Set(aptTargets.map((pkg) => basePackageName(pkg.name)))
      repositories = scan.repositories.filter((repo) =>
        repo.usedBy.some((name) => selectedNames.has(name))
      )
      if (repositories.length > 0) {
        warnings.push(
          'Die ausgewählten Pakete stammen aus Drittanbieter-Paketquellen. Diese können nach der Deinstallation mit entfernt werden, sofern keine anderen Pakete sie benötigen.'
        )
      }
    } catch (error) {
      warnings.push(`Paketquellen konnten nicht geprüft werden: ${(error as Error).message}`)
    }
  }

  return {
    packageIds: validIds,
    targets,
    removedPackages: [...removedPackages].sort((a, b) => a.localeCompare(b)),
    leftovers,
    repositories,
    commands,
    warnings,
    blocked
  }
}

export type ProgressEmitter = (event: UninstallProgress) => void

function createLogger(emitter: ProgressEmitter, initialStep: string) {
  const log: string[] = []
  return {
    log,
    update(step: string, message: string, progress?: number) {
      emitter({
        state: 'running',
        step,
        message,
        log: log.slice(-20_000),
        progress
      })
    },
    append(chunk: string) {
      log.push(chunk)
      if (log.join('\n').length > 50_000) log.splice(0, log.length - 200)
    },
    success(message: string) {
      emitter({ state: 'success', step: 'Abgeschlossen', message, log: log.slice(-20_000), progress: 100 })
    },
    error(message: string) {
      emitter({ state: 'error', step: 'Fehler', message, log: log.slice(-20_000) })
    }
  }
}

export async function executeUninstall(
  request: UninstallRequest,
  emitter: ProgressEmitter
): Promise<{ success: boolean; message: string }> {
  if (operationInProgress) {
    return { success: false, message: 'Es läuft bereits eine Deinstallation.' }
  }
  operationInProgress = true
  cachedPackages = undefined
  const logger = createLogger(emitter, 'Vorbereitung')

  try {
    if (!request || typeof request !== 'object') throw new Error('Ungültige Deinstallationsanfrage.')
    const packageIds = validateIds(request.packageIds)
    if (
      !Array.isArray(request.leftoverIds) ||
      request.leftoverIds.length > 200 ||
      request.leftoverIds.some((id) => typeof id !== 'string')
    ) {
      throw new Error('Ungültige Auswahl der Benutzerdaten.')
    }
    if (typeof request.cleanCache !== 'boolean') throw new Error('Ungültige Cache-Option.')
    if (
      !Array.isArray(request.repositoryIds) ||
      request.repositoryIds.length > 20 ||
      request.repositoryIds.some((id) => typeof id !== 'string')
    ) {
      throw new Error('Ungültige Auswahl der Paketquellen.')
    }

    logger.update('Vorbereitung', 'Paketliste und Deinstallationsplan werden erneut geprüft …', 5)
    const preview = await previewUninstall(packageIds)
    if (preview.blocked) {
      throw new Error(preview.warnings.find((warning) => warning.includes('geschützt')) ?? 'Der Vorgang ist sicherheitsbedingt gesperrt.')
    }

    const aptTargets = preview.targets.filter((pkg) => pkg.source === 'apt')
    const flatpakTargets = preview.targets.filter((pkg) => pkg.source === 'flatpak')
    const snapTargets = preview.targets.filter((pkg) => pkg.source === 'snap')
    let progress = 10

    if (aptTargets.length > 0) {
      logger.update(
        'APT-Deinstallation',
        'Administratorrechte werden über pkexec angefordert. Falls ein Systemdialog erscheint, bestätige ihn.',
        20
      )
      const names = aptTargets.map((pkg) => pkg.name)
      try {
        await executeAptPurge(names, (chunk) => {
          logger.append(chunk)
          logger.update('APT-Deinstallation', 'Pakete und Konfigurationen werden entfernt …', Math.min(progress + 35, 65))
        })
      } catch (error) {
        const detail = (error as Error).message
        if (/126|127|dismiss|cancel|abort/i.test(detail)) {
          throw new Error('Die Administratoranfrage wurde abgebrochen. Es wurde kein Benutzerdatenordner gelöscht.')
        }
        throw error
      }
      progress = 65
      invalidateRepositoryCache()
      logger.update('APT abgeschlossen', 'APT-Pakete und nicht mehr benötigte Abhängigkeiten wurden bereinigt.', progress)
    }

    if (request.repositoryIds.length > 0) {
      if (aptTargets.length === 0) {
        throw new Error('Paketquellen können nur zusammen mit APT-Paketen entfernt werden.')
      }
      logger.update(
        'Paketquellen',
        'Drittanbieter-Paketquellen und Schlüssel werden entfernt. Falls ein Systemdialog erscheint, bestätige ihn.',
        68
      )
      const removal = await removeRepositories(request.repositoryIds, (message) => {
        logger.append(message)
        logger.update('Paketquellen', 'Paketquellen werden entfernt …', 70)
      })
      logger.update(
        'Paketquellen',
        `${removal.removedFiles.length} ${removal.removedFiles.length === 1 ? 'Quelldatei' : 'Quelldateien'} und ${removal.removedKeyrings.length} ${removal.removedKeyrings.length === 1 ? 'Schlüsseldatei' : 'Schlüsseldateien'} entfernt.`,
        72
      )
    }

    if (flatpakTargets.length > 0) {
      logger.update('Flatpak-Deinstallation', 'Flatpak-App und zugehörige Daten werden entfernt …', 72)
      const names = flatpakTargets.map((pkg) => pkg.name)
      await runSuccessful('/usr/bin/flatpak', ['uninstall', '--delete-data', '-y', ...names], {
        timeoutMs: 15 * 60_000,
        onStdout: (chunk) => {
          logger.append(chunk)
          logger.update('Flatpak-Deinstallation', 'Flatpak-App wird entfernt …', 78)
        },
        onStderr: (chunk) => {
          logger.append(chunk)
          logger.update('Flatpak-Deinstallation', 'Flatpak-App wird entfernt …', 78)
        }
      })
      progress = 80
    }

    if (snapTargets.length > 0) {
      logger.update('Snap-Deinstallation', 'Administratorrechte werden angefordert …', 82)
      const names = snapTargets.map((pkg) => pkg.name)
      await runSuccessful('/usr/bin/pkexec', ['/usr/bin/snap', 'remove', '--purge', ...names], {
        timeoutMs: 15 * 60_000,
        onStdout: (chunk) => {
          logger.append(chunk)
          logger.update('Snap-Deinstallation', 'Snap-Paket und Daten werden entfernt …', 88)
        },
        onStderr: (chunk) => {
          logger.append(chunk)
          logger.update('Snap-Deinstallation', 'Snap-Paket und Daten werden entfernt …', 88)
        }
      })
      progress = 90
    }

    if (request.leftoverIds.length > 0) {
      const packageList = await getPackages()
      logger.update('Benutzerdaten', 'Ausgewählte Datenverzeichnisse werden entfernt …', 92)
      await removeLeftovers(packageIds, request.leftoverIds, packageList.packages, (message) => {
        logger.append(`${message}\n`)
        logger.update('Benutzerdaten', message, 94)
      })
    }

    if (request.cleanCache) {
      if (!(await commandExists('/usr/bin/apt-get'))) {
        throw new Error('APT ist für die Cache-Bereinigung nicht verfügbar.')
      }
      logger.update('Cache-Bereinigung', 'Der systemweite APT-Download-Cache wird geleert …', 96)
      await executeAptClean((chunk) => {
        logger.append(chunk)
        logger.update('Cache-Bereinigung', 'Cache wird bereinigt …', 98)
      })
    }

    cachedPackages = undefined
    const count = preview.targets.length
    logger.success(`${count} ${count === 1 ? 'Paket wurde' : 'Pakete wurden'} erfolgreich tief deinstalliert.`)
    return { success: true, message: 'Deinstallation abgeschlossen.' }
  } catch (error) {
    const message = (error as Error).message
    logger.error(message)
    return { success: false, message }
  } finally {
    operationInProgress = false
    cachedPackages = undefined
  }
}
