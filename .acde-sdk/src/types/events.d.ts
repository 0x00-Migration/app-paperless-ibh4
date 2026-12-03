import type { DesktopApp, WindowRect, WindowState } from './page'

interface WindowsEventOf<T extends string> {
  readonly type: T
  readonly window: number
}

export interface WindowOpenEvent extends WindowsEventOf<'windowopen'> {
  readonly appId?: string | null
  readonly title?: string | null
  readonly web?: true
  readonly icon?: string
  readonly instance?: number
  readonly key?: string
}

export interface WindowGeometryEvent extends WindowsEventOf<'windowgeometry'> {
  readonly rect: WindowRect
}

export interface WindowDeskEvent extends WindowsEventOf<'windowdesk'> {
  readonly desk: number
}

export interface CurrentDeskEvent {
  readonly type: 'currentdesk'
  readonly desk: number
}

export interface WindowTitleEvent extends WindowsEventOf<'windowtitle'> {
  readonly appId?: string | null
  readonly title?: string | null
}

export interface WindowsStateEvent extends WindowsEventOf<'windowstate'> {
  readonly state: WindowState
  readonly previous: WindowState
}

export interface WindowParentEvent extends WindowsEventOf<'windowparent'> {
  readonly parent?: number
}

export interface WindowMenuItem {
  readonly id: string
  readonly label: string
  readonly shortcut?: string
  readonly checked?: boolean
  readonly disabled?: boolean
  readonly action: boolean
}

export interface WindowMenu {
  readonly id: string
  readonly label: string
  readonly items: readonly ({ readonly type: 'separator' } | WindowMenuItem)[]
}

export interface WindowMenusEvent extends WindowsEventOf<'windowmenus'> {
  readonly menus: readonly WindowMenu[]
}

export type WindowDialogKind = 'alert' | 'confirm' | 'prompt'

export interface WindowDialogEvent extends WindowsEventOf<'windowdialog'> {
  readonly id: number
  readonly kind: WindowDialogKind
  readonly message: string
  readonly value?: string
}

export interface WindowDialogGoneEvent extends WindowsEventOf<'windowdialoggone'> {
  readonly id: number
}

export interface WindowCrashEvent extends WindowsEventOf<'windowcrash'> {
  readonly reason: string
}

export type WindowChange = 'appId' | 'title' | 'state' | 'hidden' | 'rect' | 'active' | 'parent' | 'desk' | 'stage'

export interface WindowEvent extends WindowsEventOf<'window'> {
  readonly appId: string | null
  readonly title: string | null
  readonly pid?: number
  readonly instance?: number
  readonly state: WindowState
  readonly previous?: WindowState
  readonly hidden: boolean
  readonly rect: WindowRect
  readonly active: boolean
  readonly parent?: number
  readonly desk: number
  readonly stage?: boolean
  readonly first: boolean
  readonly changed?: readonly WindowChange[]
  readonly web?: true
  readonly icon?: string
  readonly key?: string
}

export interface WindowsEventMap {
  readonly window: WindowEvent
  /** @deprecated 改用 window */
  readonly open: WindowOpenEvent
  readonly close: WindowsEventOf<'windowclose'>
  /** @deprecated 改用 window */
  readonly title: WindowTitleEvent
  /** @deprecated 改用 window */
  readonly state: WindowsStateEvent
  /** @deprecated 改用 window */
  readonly activate: WindowsEventOf<'windowactivate'>
  /** @deprecated 改用 window */
  readonly parent: WindowParentEvent
  readonly menus: WindowMenusEvent
  readonly dialog: WindowDialogEvent
  readonly dialoggone: WindowDialogGoneEvent
  readonly crash: WindowCrashEvent
  readonly hang: WindowsEventOf<'windowhang'>
  readonly responsive: WindowsEventOf<'windowresponsive'>
  readonly attention: WindowsEventOf<'windowattention'>
  readonly ready: WindowsEventOf<'windowready'>
  readonly show: WindowsEventOf<'windowshow'>
  /** @deprecated 改用 window */
  readonly geometry: WindowGeometryEvent
  /** @deprecated 改用 window */
  readonly desk: WindowDeskEvent
  readonly currentdesk: CurrentDeskEvent
}

export type WindowsEventType = keyof WindowsEventMap

export type WindowsEvent = WindowsEventMap[WindowsEventType]

export interface WindowsEvents {
  on<K extends WindowsEventType>(type: K, handler: (event: WindowsEventMap[K]) => void): () => boolean
}

export interface AppsChangedEvent {
  readonly type: 'appschanged'
  readonly apps: readonly DesktopApp[]
}

export interface NotificationEvent {
  readonly type: 'notification'
  readonly window: number
  readonly app: string | null
  readonly label: string | null
  readonly title: string
  readonly body: string
  readonly icon: string
  readonly tag: string
}

export interface DownloadEvent {
  readonly type: 'download'
  readonly window: number
  readonly app: string | null
  readonly path: string
  readonly name: string
  readonly size: number
}

export type ScreenshotEvent =
  | { readonly type: 'screenshot'; readonly path: string; readonly width: number; readonly height: number }
  | { readonly type: 'screenshot'; readonly path: string; readonly error: string }

export type ShortcutScope = 'session' | 'desktop' | 'app'

export interface ShortcutEvent {
  readonly type: 'shortcut'
  readonly window: number
  readonly key: string
  readonly title: ShortcutScope
}

export type ScreenEdge = 'top' | 'right' | 'bottom' | 'left'

export interface ScreenEdgeEvent {
  readonly type: 'screenedge'
  readonly edge: ScreenEdge
  readonly entered: boolean
  readonly output: string
}

export type GestureAction = 'desktops' | 'fullscreens' | 'overview' | 'app-windows' | 'launcher' | 'show-desktop' | 'notifications'

export interface GestureEvent {
  readonly type: 'gesture'
  readonly action: GestureAction
  readonly phase: 'begin' | 'update' | 'end' | 'cancel'
  readonly fingers: number
  readonly dx: number
  readonly dy: number
  readonly scale: number
}

export interface WindowMenuEvent {
  readonly type: 'windowmenu'
  readonly window: number
  readonly x: number
  readonly y: number
}

export interface DesktopEventMap {
  readonly download: DownloadEvent
  readonly edge: ScreenEdgeEvent
  readonly gesture: GestureEvent
  readonly notification: NotificationEvent
  readonly screenshot: ScreenshotEvent
  readonly shortcut: ShortcutEvent
  readonly windowmenu: WindowMenuEvent
}

export type TerminalEvent =
  | { readonly type: 'output'; readonly data: string }
  | { readonly type: 'cwd'; readonly path: string }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: number | null }
  | { readonly type: 'foreground'; readonly program: string; readonly busy: boolean }

export interface WindowGrabEvent {
  readonly kind: 'pointer' | 'keyboard'
  readonly granted: boolean
}

export interface WindowGrabLostEvent {
  readonly kind: 'lost'
  readonly reason: 'esc' | 'other_window' | 'focus_lost' | 'denied'
}
