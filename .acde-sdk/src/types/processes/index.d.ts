export type ProcessSignal = 'terminate' | 'kill'

export type ProcessState = 'running' | 'sleeping' | 'waiting' | 'stopped' | 'zombie' | 'idle' | 'other'

export interface ProcessEntry {
  readonly pid: number
  readonly parent: number
  readonly name: string
  readonly command: string
  readonly user: string
  readonly uid: number
  readonly own: boolean
  readonly state: ProcessState
  readonly threads: number | null
  readonly cpu: number | null
  readonly cpuTime: number | null
  readonly memory: number | null
  readonly started: number
  readonly read: number | null
  readonly written: number | null
  readonly gpu?: number
  readonly gpuMemory?: number
}

export interface CpuLoad {
  readonly usage: number
  readonly user: number
  readonly system: number
  readonly cores: readonly number[]
  readonly load: readonly [number, number, number]
}

export interface MemoryLoad {
  readonly total: number
  readonly used: number
  readonly available: number
  readonly cached: number
  readonly swapTotal: number
  readonly swapUsed: number
  readonly pressure: number | null
}

export interface DiskLoad {
  readonly read: number
  readonly written: number
  readonly reads: number
  readonly writes: number
}

export interface NetworkLoad {
  readonly name: string
  readonly received: number
  readonly sent: number
  readonly receivedTotal: number
  readonly sentTotal: number
}

export interface PowerLoad {
  readonly watts: number
  readonly charging: boolean
  readonly percent: number | null
}

export interface GpuMemory {
  readonly used: number
  readonly total: number
}

export interface GpuLoad {
  readonly id: string
  readonly driver: string
  readonly usage: number | null
  readonly engines: Readonly<Record<string, number>>
  readonly memory: GpuMemory | null
}

export interface ProcessSample {
  readonly at: number
  readonly interval: number
  readonly cpu: CpuLoad
  readonly memory: MemoryLoad
  readonly disk: DiskLoad
  readonly network: readonly NetworkLoad[]
  readonly power: PowerLoad | null
  readonly gpus?: readonly GpuLoad[]
  readonly processes: readonly ProcessEntry[]
}

export interface ProcessDetails {
  readonly pid: number
  readonly parent: number
  readonly name: string
  readonly user: string
  readonly own: boolean
  readonly command: readonly string[]
  readonly executable: string | null
  readonly cwd: string | null
  readonly started: number
  readonly files: readonly string[] | null
  readonly moreFiles: number
}

export interface AcdeProcesses {
  readonly canSignal: boolean
  sample(): Promise<ProcessSample>
  details(pid: number): Promise<ProcessDetails>
  signal(pid: number, signal: ProcessSignal): Promise<void>
}
