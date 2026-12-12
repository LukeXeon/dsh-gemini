import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { LAUNCH_AGENT_LABEL } from './installation.js'

export const DEFAULT_XPC_SERVICE_NAME = LAUNCH_AGENT_LABEL + '.xpc'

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

export function loadNativeXpcBinding(): NativeBindingModule {
  if (cachedBinding) return cachedBinding
  const require = createRequire(import.meta.url)
  const addonPath = fileURLToPath(new URL('../native/deepgemini-xpc.node', import.meta.url))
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
