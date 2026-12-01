import { createHmac, randomBytes } from 'node:crypto'

// Kennungen bleiben für denselben Plan stabil, ohne Dialogvorschauen im Hauptprozess zu speichern.
const signingKey = randomBytes(32)

export function createRemovalPreviewId(operation: 'uninstall' | 'autoremove', plan: object): string {
  return createHmac('sha256', signingKey)
    .update(JSON.stringify([operation, plan]))
    .digest('hex')
}

export function isRemovalPreviewId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
