import type {
  RepositoryCandidate,
  UninstallExecuteResult,
  UninstallPreview,
  UninstallProgress,
  UninstallRequest
} from '../shared/types'
import { commandExists, runSuccessful } from './command-runner'
import {
  aptPurgeArgs,
  invalidatePackageCache,
  listPackages,
  runPreviewSimulation
} from './package-service'
import { basePackageName, isProtectedPackage, parsePackageId } from './protected-packages'
import { removeLeftovers, scanLeftovers } from './leftover-service'
import {
  buildRepositoryRemovalPlan,
  invalidateRepositoryCache,
  scanRepositories
} from './repository-service'
import { invalidateAutoremoveCache } from './autoremove-service'
import { createRemovalPreviewId, isRemovalPreviewId } from './removal-preview'
import { invalidateResidueCache } from './residue-service'

const STEP_SEPARATOR = '--::--'
const BUNDLED_ROOT_SCRIPT = [
  'import subprocess, sys',
  'steps, cur = [], []',
  'for a in sys.argv[1:]:',
  `    if a == ${JSON.stringify(STEP_SEPARATOR)}:`,
  '        if cur:',
  '            steps.append(cur)',
  '            cur = []',
  '    else:',
  '        cur.append(a)',
  'if cur:',
  '    steps.append(cur)',
  'for i, cmd in enumerate(steps):',
  '    print(f"__DEEP_STEP_START__:{i}", flush=True)',
  '    rc = subprocess.run(cmd).returncode',
  '    if rc != 0:',
  '        sys.exit(rc)',
  '    print(f"__DEEP_STEP_DONE__:{i}", flush=True)'
].join('\n')

let operationInProgress = false

export function isUninstallInProgress(): boolean {
  return operationInProgress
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

export async function previewUninstall(packageIds: string[], force = false): Promise<UninstallPreview> {
  const validIds = validateIds(packageIds)
  const packageList = await listPackages(force)
  const byId = new Map(packageList.packages.map((pkg) => [pkg.id, pkg]))
  const targets = validIds.map((id) => {
    const pkg = byId.get(id)
    if (!pkg) throw new Error(`Das Paket ${id} ist nicht mehr installiert.`)
    return pkg
  })

  const warnings: string[] = []
  const commands: string[] = []
  const removedPackages = new Set(targets.map((pkg) => pkg.name))
  let aptRemovals: string[] = []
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
      aptRemovals = await runPreviewSimulation(names)
      for (const name of aptRemovals) {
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
      `pkexec env DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -y ${aptPurgeArgs(names).join(' ')}`
    )
    warnings.push(
      'Systemweite Konfigurationsdateien werden mit purge entfernt. Nicht mehr benötigte Abhängigkeiten werden automatisch bereinigt.'
    )
  }

  const flatpakTargets = targets.filter((pkg) => pkg.source === 'flatpak')
  if (flatpakTargets.length > 0) {
    commands.push(
      `/usr/bin/flatpak uninstall -y ${flatpakTargets.map((pkg) => pkg.name).join(' ')}`
    )
    warnings.push(
      'Flatpak-Anwendungen werden entfernt; gefundene Sandbox-Daten unter ~/.var/app können unten ausgewählt werden.'
    )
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
    previewId: createRemovalPreviewId('uninstall', {
      targets: targets
        .map(({ id, version, architecture }) => [id, version, architecture])
        .sort(([first], [second]) => first.localeCompare(second)),
      aptRemovals: [...aptRemovals].sort(),
      blocked
    }),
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

function createLogger(emitter: ProgressEmitter) {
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

interface RootStep {
  step: string
  runningMessage: string
  startProgress: number
  doneProgress: number
  doneLabel: string
  cmd: string[]
  timeoutMs: number
  invalidatePackages?: boolean
  invalidateRepositories?: boolean
}

function isPkexecCancelledError(error: unknown): boolean {
  const detail = (error as Error).message
  return /126|127|dismiss|cancel|abort/i.test(detail)
}

async function runRootSteps(
  steps: RootStep[],
  logger: ReturnType<typeof createLogger>,
  completedSteps: string[]
): Promise<void> {
  if (steps.length === 0) return

  const recordStepDone = (step: RootStep): void => {
    if (!completedSteps.includes(step.doneLabel)) {
      completedSteps.push(step.doneLabel)
    }
    if (step.invalidatePackages) invalidatePackageCache()
    if (step.invalidateRepositories) invalidateRepositoryCache()
    logger.update(step.step, `${step.doneLabel}.`, step.doneProgress)
  }

  if (steps.length === 1) {
    const single = steps[0]
    logger.update(
      single.step,
      'Administratorrechte werden über pkexec angefordert. Falls ein Systemdialog erscheint, bestätige ihn.',
      single.startProgress
    )
    try {
      await runSuccessful('/usr/bin/pkexec', single.cmd, {
        timeoutMs: single.timeoutMs,
        maxBufferBytes: 32 * 1024 * 1024,
        onStdout: (chunk) => {
          logger.append(chunk)
          logger.update(single.step, single.runningMessage, Math.min(single.doneProgress - 2, single.startProgress + 15))
        },
        onStderr: (chunk) => {
          logger.append(chunk)
          logger.update(single.step, single.runningMessage, Math.min(single.doneProgress - 2, single.startProgress + 15))
        }
      })
      recordStepDone(single)
      return
    } catch (error) {
      if (isPkexecCancelledError(error)) {
        throw new Error('Die Administratoranfrage wurde abgebrochen. Es wurde kein Benutzerdatenordner gelöscht.')
      }
      throw error
    }
  }

  const canBundle =
    (await commandExists('/usr/bin/python3')) &&
    steps.every((step) => !step.cmd.includes(STEP_SEPARATOR))

  if (canBundle) {
    const bundledArgs: string[] = []
    for (const [index, step] of steps.entries()) {
      if (index > 0) bundledArgs.push(STEP_SEPARATOR)
      bundledArgs.push(...step.cmd)
    }

    const totalTimeout = steps.reduce((sum, step) => sum + step.timeoutMs, 0)
    let currentStepIndex = 0
    let stdoutCarry = ''

    logger.update(
      steps[0].step,
      'Administratorrechte werden einmalig über pkexec angefordert. Falls ein Systemdialog erscheint, bestätige ihn.',
      steps[0].startProgress
    )

    const processStdout = (chunk: string): void => {
      const combined = stdoutCarry + chunk
      const lines = combined.split('\n')
      stdoutCarry = lines.pop() ?? ''

      const visibleLines: string[] = []
      for (const line of lines) {
        const startMatch = line.match(/^__DEEP_STEP_START__:(\d+)$/)
        if (startMatch) {
          const idx = Number.parseInt(startMatch[1], 10)
          if (steps[idx]) {
            currentStepIndex = idx
            logger.update(steps[idx].step, steps[idx].runningMessage, steps[idx].startProgress)
          }
          continue
        }
        const doneMatch = line.match(/^__DEEP_STEP_DONE__:(\d+)$/)
        if (doneMatch) {
          const idx = Number.parseInt(doneMatch[1], 10)
          if (steps[idx]) recordStepDone(steps[idx])
          continue
        }
        visibleLines.push(`${line}\n`)
      }

      if (visibleLines.length > 0) {
        logger.append(visibleLines.join(''))
        const active = steps[currentStepIndex]
        if (active) {
          logger.update(active.step, active.runningMessage, Math.min(active.doneProgress - 2, active.startProgress + 10))
        }
      }
    }

    try {
      await runSuccessful(
        '/usr/bin/pkexec',
        ['/usr/bin/python3', '-I', '-c', BUNDLED_ROOT_SCRIPT, ...bundledArgs],
        {
          timeoutMs: totalTimeout,
          maxBufferBytes: 32 * 1024 * 1024,
          onStdout: processStdout,
          onStderr: (chunk) => {
            logger.append(chunk)
            const active = steps[currentStepIndex]
            if (active) {
              logger.update(active.step, active.runningMessage, Math.min(active.doneProgress - 2, active.startProgress + 10))
            }
          }
        }
      )
      if (stdoutCarry) processStdout('\n')
      for (const step of steps) {
        if (!completedSteps.includes(step.doneLabel)) {
          recordStepDone(step)
        }
      }
      return
    } catch (error) {
      if (isPkexecCancelledError(error)) {
        throw new Error('Die Administratoranfrage wurde abgebrochen. Es wurde kein Benutzerdatenordner gelöscht.')
      }
      throw error
    }
  }

  for (const step of steps) {
    await runRootSteps([step], logger, completedSteps)
  }
}

export async function executeUninstall(
  request: UninstallRequest,
  emitter: ProgressEmitter
): Promise<UninstallExecuteResult> {
  if (operationInProgress) {
    return { success: false, message: 'Es läuft bereits eine Deinstallation.' }
  }
  operationInProgress = true
  const logger = createLogger(emitter)
  const completedSteps: string[] = []

  try {
    if (!request || typeof request !== 'object') throw new Error('Ungültige Deinstallationsanfrage.')
    if (!isRemovalPreviewId(request.previewId)) {
      throw new Error('Bitte öffne und bestätige eine gültige Deinstallationsvorschau.')
    }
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
    const preview = await previewUninstall(packageIds, true)
    if (preview.blocked || preview.previewId !== request.previewId) {
      return {
        success: false,
        message: preview.blocked
          ? 'Die aktuelle Vorschau ist gesperrt. Die Deinstallation wurde nicht gestartet.'
          : 'Die Vorschau hat sich geändert. Prüfe und bestätige die aktualisierte Paketliste erneut.',
        updatedPreview: preview
      }
    }

    const aptTargets = preview.targets.filter((pkg) => pkg.source === 'apt')
    const flatpakTargets = preview.targets.filter((pkg) => pkg.source === 'flatpak')
    const snapTargets = preview.targets.filter((pkg) => pkg.source === 'snap')

    const rootSteps: RootStep[] = []

    if (aptTargets.length > 0) {
      rootSteps.push({
        step: 'APT-Deinstallation',
        runningMessage: 'Pakete und Konfigurationen werden entfernt …',
        startProgress: 15,
        doneProgress: 60,
        doneLabel: 'APT-Pakete entfernt',
        cmd: ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', '-y', ...aptPurgeArgs(aptTargets.map((pkg) => pkg.name))],
        timeoutMs: 30 * 60_000,
        invalidatePackages: true,
        invalidateRepositories: true
      })
    }

    if (request.repositoryIds.length > 0) {
      if (aptTargets.length === 0) {
        throw new Error('Paketquellen können nur zusammen mit APT-Paketen entfernt werden.')
      }
      const repoPlan = await buildRepositoryRemovalPlan(request.repositoryIds)
      if (repoPlan.files.length > 0 || repoPlan.keyrings.length > 0) {
        rootSteps.push({
          step: 'Paketquellen',
          runningMessage: 'Drittanbieter-Paketquellen und Schlüssel werden entfernt …',
          startProgress: 62,
          doneProgress: 70,
          doneLabel: `${repoPlan.files.length} Quelldatei(en) und ${repoPlan.keyrings.length} Schlüsseldatei(en) entfernt`,
          cmd: ['/usr/bin/rm', '-f', '--', ...repoPlan.files, ...repoPlan.keyrings],
          timeoutMs: 120_000,
          invalidateRepositories: true
        })
      }
    }

    if (snapTargets.length > 0) {
      rootSteps.push({
        step: 'Snap-Deinstallation',
        runningMessage: 'Snap-Pakete und Daten werden entfernt …',
        startProgress: 72,
        doneProgress: 80,
        doneLabel: 'Snap-Pakete entfernt',
        cmd: ['/usr/bin/snap', 'remove', '--purge', ...snapTargets.map((pkg) => pkg.name)],
        timeoutMs: 15 * 60_000,
        invalidatePackages: true
      })
    }

    if (request.cleanCache) {
      if (!(await commandExists('/usr/bin/apt-get'))) {
        throw new Error('APT ist für die Cache-Bereinigung nicht verfügbar.')
      }
      rootSteps.push({
        step: 'Cache-Bereinigung',
        runningMessage: 'Der systemweite APT-Download-Cache wird geleert …',
        startProgress: 81,
        doneProgress: 85,
        doneLabel: 'APT-Cache geleert',
        cmd: ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get', 'clean'],
        timeoutMs: 5 * 60_000
      })
    }

    await runRootSteps(rootSteps, logger, completedSteps)

    if (flatpakTargets.length > 0) {
      logger.update('Flatpak-Deinstallation', 'Flatpak-App wird entfernt …', 88)
      const names = flatpakTargets.map((pkg) => pkg.name)
      await runSuccessful('/usr/bin/flatpak', ['uninstall', '-y', ...names], {
        timeoutMs: 15 * 60_000,
        onStdout: (chunk) => {
          logger.append(chunk)
          logger.update('Flatpak-Deinstallation', 'Flatpak-App wird entfernt …', 91)
        },
        onStderr: (chunk) => {
          logger.append(chunk)
          logger.update('Flatpak-Deinstallation', 'Flatpak-App wird entfernt …', 91)
        }
      })
      invalidatePackageCache()
      completedSteps.push('Flatpak-Pakete entfernt')
    }

    if (request.leftoverIds.length > 0) {
      logger.update('Benutzerdaten', 'Ausgewählte Datenverzeichnisse werden entfernt …', 94)
      await removeLeftovers(packageIds, request.leftoverIds, preview.targets, (message) => {
        logger.append(`${message}\n`)
        logger.update('Benutzerdaten', message, 97)
      })
      completedSteps.push('Benutzerdaten bereinigt')
    }

    invalidatePackageCache()
    invalidateResidueCache()
    invalidateAutoremoveCache()
    const count = preview.targets.length
    logger.success(`${count} ${count === 1 ? 'Paket wurde' : 'Pakete wurden'} erfolgreich tief deinstalliert.`)
    return { success: true, message: 'Deinstallation abgeschlossen.' }
  } catch (error) {
    if (completedSteps.length > 0) {
      invalidatePackageCache()
      invalidateRepositoryCache()
      invalidateResidueCache()
      invalidateAutoremoveCache()
    }
    const baseMessage = (error as Error).message
    const message =
      completedSteps.length > 0
        ? `${baseMessage} (Bereits abgeschlossen: ${completedSteps.join(', ')})`
        : baseMessage
    logger.error(message)
    return { success: false, message }
  } finally {
    operationInProgress = false
  }
}
