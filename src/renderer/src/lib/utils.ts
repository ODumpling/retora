import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/** Adds the ids to `seen`. True when any of them was not in it before. */
export function markSeen(seen: Set<string>, ids: string[]): boolean {
  let unseen = false
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    unseen = true
  }
  return unseen
}
