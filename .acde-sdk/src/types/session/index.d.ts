export interface AcdeSession {
  own(): boolean
  lock(): Promise<void>
  logout(): Promise<void>
  reboot(): Promise<void>
  poweroff(): Promise<void>
  languages(): Promise<string[]>
  setLanguages(tags: readonly string[]): Promise<void>
  setLanguage(tag: string): Promise<void>
  formats(): Promise<SessionFormats>
  setFormats(region: string | null): Promise<void>
  others(): Promise<SessionOther[]>
  switchUser(): Promise<void>
}

export interface SessionFormats {
  readonly region: string | null
  readonly effective: string
}

export interface SessionOther {
  readonly user: string
  readonly uid: number
  readonly place: string | null
  readonly remote: boolean
}
