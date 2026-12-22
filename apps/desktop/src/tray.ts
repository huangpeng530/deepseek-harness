/** Desktop system tray: the always-present way back to a hidden window and the explicit quit entry. */

import { Menu, nativeImage, Tray } from 'electron'
import { formatDesktopMessage } from './locale.ts'
import type { DesktopLocale } from './locale.ts'

/** Main-process actions the tray triggers; both run the same paths as the window and application menu. */
export interface DesktopTrayOptions {
  /** Windows multi-size ICO or Linux application PNG. */
  readonly iconPath: string
  readonly locale: () => DesktopLocale
  /** Show, restore, and focus the primary window; a double-click always lands here. */
  readonly open: () => void
  /** Switch the primary window between visible and hidden; a single click lands here (defaults to {@link open}). */
  readonly toggle?: () => void
  /** Open the application's log directory (main-process userData). */
  readonly openLogs: () => void
  /** Running task count from the Host, or undefined while it is unavailable; a static tooltip then applies. */
  readonly runningTasks?: () => number | undefined
  /** Request quit through the same confirmation as every other quit entry. */
  readonly quit: () => void
}

/** Tray icon present for the whole run, not only while the window is hidden. */
export class DesktopTray {
  private tray: Tray | undefined

  /** @param options - Icon path, locale reader, and the open, toggle, log-directory, and quit actions. */
  constructor(private readonly options: DesktopTrayOptions) {
    const tray = new Tray(nativeImage.createFromPath(options.iconPath))
    this.tray = tray
    tray.on('click', () => { (this.options.toggle ?? this.options.open)() })
    // A double-click always restores, whatever the single click of the same gesture toggled.
    tray.on('double-click', () => { this.options.open() })
    this.relabel()
  }

  /** Rebuild the tooltip and context menu in the current locale. */
  relabel(): void {
    const tray = this.tray
    if (tray === undefined) return
    const { messages } = this.options.locale()
    tray.setToolTip(this.tooltip())
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: messages.openApplication, click: () => { this.options.open() } },
      { type: 'separator' },
      { label: messages.openLogDirectory, click: () => { this.options.openLogs() } },
      { type: 'separator' },
      { label: messages.quitApplication, click: () => { this.options.quit() } },
    ]))
  }

  /** Running task count from the Host, or undefined when the Host cannot answer; never throws. */
  private runningTasks(): number | undefined {
    try { return this.options.runningTasks?.() } catch (_readerFailed) { return undefined }
  }

  /** Live task count in the tooltip; the static product name while the Host cannot answer. */
  private tooltip(): string {
    const { messages } = this.options.locale()
    const running = this.runningTasks()
    return running === undefined
      ? messages.aboutProduct
      : formatDesktopMessage(messages.trayTooltipRunning, { count: String(running) })
  }

  /** Remove the icon; called once the quit is confirmed so no dead icon outlives the process. */
  dispose(): void {
    const tray = this.tray
    this.tray = undefined
    tray?.destroy()
  }
}
