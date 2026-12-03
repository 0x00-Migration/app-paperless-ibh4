/// <reference path="./modules/app-modules.d.ts" />
import type * as Page from './types/page'
import type { AcdeCapabilities } from './types/capabilities'

export type * from './types/manifest'
export type * from './types/page'
export type * from './types/service'
export type * from './types/config'
export type * from './types/capabilities'
export type * from './types/places'
export type * from './types/window-look/index'
export type * from './types/sounds/index'
export type * from './types/actions/index'

export interface AppModules {
  readonly fs: Page.AcdeFs
  readonly office: Page.AcdeOffice
  readonly terminal: Page.AcdeTerminals
  readonly network: Page.AcdeNetwork
  readonly system: Page.AcdeSystem
  readonly processes: Page.AcdeProcesses
  readonly bluetooth: Page.AcdeBluetooth
  readonly audio: Page.AcdeAudio
  readonly devices: Page.AcdeDevices
  readonly power: Page.AcdePower
  readonly input: Page.AcdeInput
  readonly display: Page.AcdeDisplay
  readonly launch: Page.AcdeLaunch
  readonly apps: Page.AcdeAppList
  readonly open: Page.AcdeOpen
  readonly openPath: Page.AcdeOpenFiles['openPath']
  readonly handlers: Page.AcdeOpenFiles['handlers']
  readonly window: Page.AcdeWindow
  readonly services: Page.AcdeServices
  readonly actions: import('./types/actions/index').AcdeActions
  readonly capabilities: AcdeCapabilities
}
