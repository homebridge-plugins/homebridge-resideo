/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * command-queue.ts: homebridge-resideo.
 */
import { safeTimerMs } from '../../utils.js'

interface Waiter {
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * Collects the changes a controller makes and sends them to Resideo together.
 *
 * One tap in the Home app can change the mode and both temperatures, and each
 * of those calls its own handler. They all wait here for the same request, so
 * Homebridge puts every one of them back when that request fails.
 */
export class CommandQueue<Wanted extends object> {
  private wanted: Partial<Wanted> = {}
  private waiters: Waiter[] = []
  private timer?: ReturnType<typeof setTimeout>
  private sending: Promise<void> = Promise.resolve()
  private inFlight = 0

  constructor(
    private readonly delayMs: number,
    private readonly send: (wanted: Partial<Wanted>) => Promise<void>,
  ) {}

  /** Whether a change is waiting or on its way, so Resideo's status is out of date */
  get busy(): boolean {
    return this.waiters.length > 0 || this.inFlight > 0
  }

  /** Whether a newer change waits for the one which is on its way */
  get hasNewer(): boolean {
    return this.waiters.length > 0 || this.inFlight > 1
  }

  /** Ask for a change. Resolves once Resideo has it, rejects when it does not. */
  request(change: Partial<Wanted>): Promise<void> {
    Object.assign(this.wanted, change)
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.flush(), safeTimerMs(this.delayMs))
    })
  }

  /** Goes along with a change which is made at the same time, but is no reason to send one */
  addToNext(change: Partial<Wanted>): void {
    Object.assign(this.wanted, change)
    if (this.waiters.length === 0) {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.wanted = {}
      }, safeTimerMs(this.delayMs))
    }
  }

  stop(): void {
    clearTimeout(this.timer)
    this.waiters.splice(0).forEach(waiter => waiter.reject(new Error('The plugin is shutting down')))
  }

  private flush(): void {
    const { wanted } = this
    const waiters = this.waiters.splice(0)
    this.wanted = {}
    this.inFlight += 1
    // One request at a time, so an older one can never land after a newer one
    this.sending = this.sending.then(async () => {
      try {
        await this.send(wanted)
        this.inFlight -= 1
        waiters.forEach(waiter => waiter.resolve())
      } catch (error) {
        this.inFlight -= 1
        waiters.forEach(waiter => waiter.reject(error))
      }
    })
  }
}
