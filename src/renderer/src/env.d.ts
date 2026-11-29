/// <reference types="vite/client" />
import type { RetoraApi } from '../../preload'

declare global {
  interface Window {
    retora: RetoraApi
  }
}
