import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'

export interface CommandOptions {
  timeoutMs?: number
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  maxBufferBytes?: number
}

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  maxBufferExceeded?: boolean
}

export function runCommand(
  command: string,
  args: string[],
  options: CommandOptions = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        LC_ALL: 'C',
        LANG: 'C',
        DEBIAN_FRONTEND: 'noninteractive'
      }
    })

    const maxBuffer = options.maxBufferBytes ?? 24 * 1024 * 1024
    let stdout = ''
    let stderr = ''
    let bufferSize = 0
    let timedOut = false
    let maxBufferExceeded = false
    let settled = false
    let killTimer: NodeJS.Timeout | undefined

    const terminateChild = (): void => {
      if (settled) return
      child.kill('SIGTERM')
      if (!killTimer) {
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000)
        killTimer.unref()
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      terminateChild()
    }, options.timeoutMs ?? 120_000)

    const appendOutput = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (maxBufferExceeded) return
      if (bufferSize + chunk.length > maxBuffer) {
        maxBufferExceeded = true
        terminateChild()
        return
      }
      bufferSize += chunk.length
      const text = chunk.toString('utf8')
      if (target === 'stdout') {
        stdout += text
        options.onStdout?.(text)
      } else {
        stderr += text
        options.onStderr?.(text)
      }
    }

    child.stdout.on('data', (chunk: Buffer) => appendOutput('stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => appendOutput('stderr', chunk))

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({ code, stdout, stderr, timedOut, maxBufferExceeded })
    })
  })
}

export async function commandExists(command: string): Promise<boolean> {
  try {
    await access(command, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function runSuccessful(
  command: string,
  args: string[],
  options: CommandOptions = {}
): Promise<CommandResult> {
  const result = await runCommand(command, args, options)
  if (result.timedOut) {
    throw new Error(`Der Befehl wurde nach einem Timeout beendet: ${command}`)
  }
  if (result.maxBufferExceeded) {
    throw new Error(`Die Befehlsausgabe hat das Speicherlimit überschritten: ${command}`)
  }
  if (result.code !== 0) {
    const message = result.stderr.trim() || result.stdout.trim() || `Exit-Code ${result.code}`
    throw new Error(message)
  }
  return result
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await mapper(items[index], index)
      }
    })
  )

  return results
}
