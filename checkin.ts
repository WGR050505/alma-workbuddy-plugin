export type CheckinStatus = { day: string; eligible: boolean; checkedIn: boolean }
export type CheckinResult = 'already-checked-in' | 'unavailable' | 'attempted' | 'claimed' | 'unknown'

export interface CheckinDependencies {
  status(account: string): Promise<CheckinStatus>
  claim(account: string): Promise<void>
  reserve(account: string, day: string): Promise<boolean>
}

export function createCheckinRunner(deps: CheckinDependencies) {
  const running = new Map<string, Promise<CheckinResult>>()

  async function run(account: string): Promise<CheckinResult> {
    try {
      const status = await deps.status(account)
      if (status.checkedIn === true) return 'already-checked-in'
      if (status.checkedIn !== false || status.eligible !== true || !/^\d{4}-\d{2}-\d{2}$/.test(status.day)) return 'unavailable'
      if (!await deps.reserve(account, status.day)) return 'attempted'
      await deps.claim(account)
      return 'claimed'
    } catch {
      return 'unknown'
    }
  }

  return function checkin(account: string): Promise<CheckinResult> {
    const existing = running.get(account)
    if (existing) return existing
    const pending = run(account).finally(() => running.delete(account))
    running.set(account, pending)
    return pending
  }
}
