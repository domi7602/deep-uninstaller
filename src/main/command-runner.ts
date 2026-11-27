import { spawn } from 'node:child_process'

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
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 3000).unref()
    }, options.timeoutMs ?? 120_000)

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdout += text
      bufferSize += chunk.length
      options.onStdout?.(text)
      if (bufferSize > maxBuffer) {
        child.kill('SIGTERM')
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      bufferSize += chunk.length
      options.onStderr?.(text)
      if (bufferSize > maxBuffer) {
        child.kill('SIGTERM')
      }
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

export async function commandExists(command: string): Promise<boolean> {
  const { access } = await import('node:fs/promises')
  try {
    await access(command)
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
  if (result.code !== 0) {
    const message = result.stderr.trim() || result.stdout.trim() || `Exit-Code ${result.code}`
    throw new Error(message)
  }
  return result
}
