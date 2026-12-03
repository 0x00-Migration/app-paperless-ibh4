import type { FsRootName } from './places'
import type { IconName, ShellModule } from './names'

export type { IconName, ShellModule }

export interface PackageManifest {
  readonly apiLevel?: number
  readonly desktops?: readonly DesktopManifest[]
  readonly apps?: readonly AppManifest[]
  readonly assets?: Readonly<Record<string, readonly string[]>>
  readonly services?: readonly ServiceManifest[]
}

export interface DesktopManifest {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly entry: string
  readonly lock?: string
  /** the desktop's icon: a `.svg` or `.png` inside the package (a path like `entry`); hosts without acdes show it for the session, such as
   * in the macOS Dock */
  readonly icon?: string
  readonly services?: readonly (string | DesktopService)[]
  readonly heapMb?: number
  readonly backend?: DesktopBackend
}

export interface DesktopBackend {
  /** the systemd unit template (ending in `@`) acdes starts the backend as */
  readonly unit: string
  /** on hosts without acdes (acdev dev on macOS, or Linux without acdes; not on Windows yet): the module Bun runs as the backend, its channel to the
   * session on stdin / stdout */
  readonly program?: DesktopBackendProgram
}

export interface DesktopBackendProgram {
  /** a path inside the package, such as `dist/backend/main.js` */
  readonly entry: string
  readonly args?: readonly string[]
}

export interface DesktopService {
  readonly name: string
  readonly modules?: readonly ShellModule[]
  readonly backend?: string
}

/** The window frame: true (the runtime's titlebar, the default), false (none), or 'overlay' (no titlebar, the window controls float over the page). */
export type AppFrame = boolean | 'overlay'

export interface AppManifest {
  readonly id: string
  readonly label: string
  readonly icon: IconName
  readonly entry: string
  readonly capabilities?: Capabilities
  readonly heapMb?: number
  readonly size?: readonly [number, number]
  readonly multiple?: boolean
  readonly frame?: AppFrame
  readonly mimeTypes?: readonly string[]
  readonly schemes?: readonly string[]
  readonly requests?: readonly string[]
  readonly backend?: AppBackend
  readonly optional?: readonly string[]
  readonly services?: readonly string[]
  readonly sensitive?: boolean
  readonly window?: AppWindow
  readonly lifecycle?: AppLifecycle
  readonly actions?: readonly import('./actions/index').AppAction[]
}

export interface AppLifecycle {
  readonly suspendable?: boolean
  readonly endsAnytime?: boolean
}

export interface AppWindow {
  readonly material?: import('./window-look/index').MaterialName | import('./window-look/index').WindowMaterial
  readonly preload?: string
  readonly hidden?: boolean
  readonly world?: 'main' | 'isolated'
}

export type BackendLifetime = 'window' | 'app'

export interface AppBackend {
  readonly entry: string
  readonly port?: number
  readonly lifetime?: BackendLifetime
}

export interface Capabilities {
  readonly fs?: boolean | { readonly roots?: readonly FsRootName[]; readonly paths?: boolean }
  readonly terminal?: boolean
  readonly network?: boolean
  readonly system?: boolean
  readonly processes?: boolean | { readonly signal?: boolean }
  readonly bluetooth?: boolean
  readonly audio?: boolean
  readonly devices?: boolean
  readonly power?: boolean
  readonly input?: boolean
  readonly display?: boolean
  readonly idleDetection?: boolean
  readonly office?: boolean
  readonly launch?: boolean
  readonly slots?: boolean
  readonly open?: boolean | readonly string[]
  readonly openFiles?: boolean
  readonly windows?: boolean
  readonly packages?: boolean
  readonly session?: boolean
  readonly desktops?: boolean
  readonly inspect?: boolean
  readonly desktop?: boolean
  readonly setDefault?: boolean
  readonly software?: boolean
  readonly ime?: boolean
  readonly camera?: boolean
  readonly microphone?: boolean
  readonly [service: string]: unknown
}

export interface ServiceManifest {
  readonly name: string
  readonly module: string
}
