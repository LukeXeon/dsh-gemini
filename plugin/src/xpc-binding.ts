import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchAgentLabel } from './installation.js'

export const DEFAULT_XPC_SERVICE_NAME = launchAgentLabel() + '.xpc'

export interface XpcStreamLike {
  readonly initialReply: string
  nextEvent(): Promise<string | null>
  close(): void
}

export interface XpcTransport {
  readonly serviceName?: string
  request(method: string, payloadJson: string, timeoutMs?: number): Promise<string>
  openStream(method: string, payloadJson: string, timeoutMs?: number): Promise<XpcStreamLike>
  close(): void
}

interface NativeBindingModule {
  defaultXpcServiceName(): string
  NativeXpcClient: new (serviceName?: string) => XpcTransport
  compactMessagesLocal?(inputJson: string): string
  tokenizeHybridNative?(text: string): string[]
}

let cachedBinding: NativeBindingModule | null = null
let nativeLoadAttempted = false
let testTransportFactory: ((serviceName?: string) => XpcTransport) | null = null

export function setXpcTransportFactoryForTest(
  factory: ((serviceName?: string) => XpcTransport) | null,
): void {
  testTransportFactory = factory
}

function resolveAddonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', 'native', 'deepgemini-xpc.node'),
    resolve(here, '..', '..', 'native', 'deepgemini-xpc.node'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return join(resolve(here, '..', 'native'), 'deepgemini-xpc.node')
}

export function loadNativeXpcBinding(): NativeBindingModule {
  if (cachedBinding) return cachedBinding
  const require = createRequire(import.meta.url)
  const addonPath = resolveAddonPath()
  cachedBinding = require(addonPath) as NativeBindingModule
  nativeLoadAttempted = true
  return cachedBinding
}

export function tryLoadNativeBinding(): NativeBindingModule | null {
  if (cachedBinding) return cachedBinding
  if (nativeLoadAttempted) return null
  nativeLoadAttempted = true
  try {
    return loadNativeXpcBinding()
  } catch {
    return null
  }
}

export function createNativeXpcTransport(serviceName?: string): XpcTransport {
  if (testTransportFactory) {
    return testTransportFactory(serviceName)
  }
  const binding = loadNativeXpcBinding()
  return new binding.NativeXpcClient(serviceName)
}
