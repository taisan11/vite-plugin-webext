export interface MessageContract<Request = unknown, Response = unknown> {
  request: Request
  response: Response
}

declare global {
  interface WebextMessageMap {}
}

type KnownMessageType = keyof WebextMessageMap & string

export type MessageType = [KnownMessageType] extends [never] ? string : KnownMessageType
type ResolvedMessageContract<T extends MessageType> = T extends keyof WebextMessageMap
  ? WebextMessageMap[T]
  : MessageContract

export type MessageRequest<T extends MessageType> =
  ResolvedMessageContract<T> extends MessageContract<infer Request, unknown> ? Request : unknown
export type MessageResponse<T extends MessageType> =
  ResolvedMessageContract<T> extends MessageContract<unknown, infer Response> ? Response : unknown

export interface TypedMessage<T extends MessageType = MessageType> {
  type: T
  payload: MessageRequest<T>
}

export interface MessageSender {
  id?: string
  tab?: {
    id?: number
    url?: string
    title?: string
    [key: string]: unknown
  }
  frameId?: number
  url?: string
  origin?: string
  documentId?: string
  [key: string]: unknown
}

export type MessageHandlerResult<T extends MessageType> =
  [MessageResponse<T>] extends [void]
    ? void | Promise<void>
    : MessageResponse<T> | Promise<MessageResponse<T>>

export type MessageHandler<T extends MessageType> = (
  payload: MessageRequest<T>,
  sender: MessageSender,
) => MessageHandlerResult<T>

export type MessageResponseCallback = (response?: unknown) => void

export interface MessageListener {
  (message: unknown, sender: MessageSender, sendResponse: MessageResponseCallback): boolean | void
}

interface RuntimeNamespace {
  sendMessage(message: unknown, options?: unknown): Promise<unknown>
  onMessage?: {
    addListener(listener: MessageListener): void
    removeListener(listener: MessageListener): void
  }
}

interface TabsNamespace {
  sendMessage(tabId: number, message: unknown, options?: unknown): Promise<unknown>
}

interface BrowserLike {
  runtime?: RuntimeNamespace
  tabs?: TabsNamespace
}

export function createMessage<T extends MessageType>(
  type: T,
  payload: MessageRequest<T>,
): TypedMessage<T> {
  return { type, payload }
}

export function sendMessage<T extends MessageType>(
  type: T,
  payload: MessageRequest<T>,
  options?: unknown,
): Promise<MessageResponse<T>> {
  return resolveRuntimeNamespace().sendMessage({ type, payload }, options) as Promise<
    MessageResponse<T>
  >
}

export function sendMessageToTab<T extends MessageType>(
  tabId: number,
  type: T,
  payload: MessageRequest<T>,
  options?: unknown,
): Promise<MessageResponse<T>> {
  return resolveTabsNamespace().sendMessage(tabId, { type, payload }, options) as Promise<
    MessageResponse<T>
  >
}

/**
 * Register a typed message handler for the given message type.
 * Returns a function that removes the listener.
 */
export function onMessage<T extends MessageType>(
  type: T,
  handler: MessageHandler<T>,
): () => void {
  const runtime = resolveRuntimeNamespace()
  const event = runtime.onMessage
  if (!event) {
    throw new Error(
      '[vite-plugin-webext] Could not resolve browser.runtime.onMessage for messaging helpers.',
    )
  }

  const listener: MessageListener = (message, sender, sendResponse) => {
    if (!message || typeof message !== 'object' || (message as { type?: unknown }).type !== type) {
      return
    }
    let result: unknown
    try {
      result = handler((message as { payload: MessageRequest<T> }).payload, sender)
    } catch (error) {
      console.error('[vite-plugin-webext] Message handler failed:', error)
      sendResponse(undefined)
      return
    }
    if (isPromiseLike(result)) {
      result.then(sendResponse, (error) => {
        console.error('[vite-plugin-webext] Message handler failed:', error)
        sendResponse(undefined)
      })
      return true
    }
    sendResponse(result)
  }

  event.addListener(listener)
  return () => event.removeListener(listener)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function resolveRuntimeNamespace(): RuntimeNamespace {
  const runtime = resolveExtensionApi().runtime
  if (!runtime) {
    throw new Error(
      '[vite-plugin-webext] Could not resolve browser.runtime namespace for messaging helpers.',
    )
  }
  return runtime
}

function resolveTabsNamespace(): TabsNamespace {
  const tabs = resolveExtensionApi().tabs
  if (!tabs) {
    throw new Error(
      '[vite-plugin-webext] Could not resolve browser.tabs namespace for messaging helpers.',
    )
  }
  return tabs
}

function resolveExtensionApi(): BrowserLike {
  const extensionApi = globalThis as typeof globalThis & {
    browser?: BrowserLike
    chrome?: BrowserLike
  }
  return extensionApi.browser ?? extensionApi.chrome ?? {}
}
