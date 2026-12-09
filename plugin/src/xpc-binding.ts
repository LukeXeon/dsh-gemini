import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_XPC_SERVICE_NAME = 'io.dsh.gemini-daemon.xpc'

export interface XpcStreamLike {
  readonly initialReply: string
  nextEvent(): Promise<string | null>
  close(): void
}

export interface NativeXpcServerLike {
  broadcastEvent(payloadJson: string): number
  subscriberCount(): number
  selfTestCall(method: string, payloadJson: string): Promise<string>
  close(): void
}

export interface XpcTransport {
  readonly serviceName?: string
  request(method: string, payloadJson: string, timeoutMs?: number): Promise<string>
  registerServerEndpoint?(
    method: string,
    payloadJson: string,
    server: NativeXpcServerLike,
    timeoutMs?: number,
  ): Promise<string>
  openStream(method: string, payloadJson: string, timeoutMs?: number): Promise<XpcStreamLike>
  close(): void
}

export interface NativeBindingModule {
  defaultXpcServiceName(): string
  selfTestAnonymousXpc(): Promise<boolean>
  createXpcServer(
    onRequest: (method: string, payloadJson: string) => Promise<string>,
  ): Promise<NativeXpcServerLike>
  NativeXpcClient: new (serviceName?: string) => XpcTransport
}

let cachedBinding: NativeBindingModule | null = null
let testTransportFactory: ((serviceName?: string) => XpcTransport) | null = null

export function setXpcTransportFactoryForTest(
  factory: ((serviceName?: string) => XpcTransport) | null,
): void {
  testTransportFactory = factory
}

function resolveAddonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', 'native', 'dsh-gemini-xpc.node'),
    resolve(here, '..', '..', 'native', 'dsh-gemini-xpc.node'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return join(resolve(here, '..', 'native'), 'dsh-gemini-xpc.node')
}

export function loadNativeXpcBinding(): NativeBindingModule {
  if (cachedBinding) return cachedBinding
  const require = createRequire(import.meta.url)
  const addonPath = resolveAddonPath()
  cachedBinding = require(addonPath) as NativeBindingModule
  return cachedBinding
}

export function createNativeXpcTransport(serviceName?: string): XpcTransport {
  if (testTransportFactory) {
    return testTransportFactory(serviceName)
  }
  const binding = loadNativeXpcBinding()
  return new binding.NativeXpcClient(serviceName)
}

export async function createNativeXpcServer(
  onRequest: (method: string, payloadJson: string) => Promise<string>,
): Promise<NativeXpcServerLike> {
  const binding = loadNativeXpcBinding()
  return await binding.createXpcServer(onRequest)
}
