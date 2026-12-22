import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { DesktopTray } from '../src/tray.ts'

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const trays: FakeTray[] = []
  class FakeTray extends EventEmitter {
    readonly setToolTip = vi.fn()
    readonly setContextMenu = vi.fn()
    readonly destroy = vi.fn()
    constructor(readonly image: unknown) { super(); trays.push(this) }
  }
  const menus: MenuItemConstructorOptions[][] = []
  return {
    trays, FakeTray, menus,
    createFromPath: vi.fn((path: string) => ({ path })),
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => { menus.push(template); return { template } }),
  }
})
vi.mock('electron', () => ({
  Tray: native.FakeTray,
  nativeImage: { createFromPath: native.createFromPath },
  Menu: { buildFromTemplate: native.buildFromTemplate },
}))

afterEach(() => { native.trays.length = 0; native.menus.length = 0; vi.clearAllMocks() })

function setup(locale = 'en') {
  let current = resolveDesktopLocale(locale)
  let running: number | undefined
  const open = vi.fn()
  const toggle = vi.fn()
  const openLogs = vi.fn()
  const quit = vi.fn()
  const tray = new DesktopTray({
    iconPath: 'C:/app/resources/tray.ico',
    locale: () => current,
    open,
    toggle,
    openLogs,
    runningTasks: () => running,
    quit,
  })
  return {
    tray, open, toggle, openLogs, quit, native: native.trays[0]!,
    setLocale: (next: string) => { current = resolveDesktopLocale(next) },
    setRunning: (next: number | undefined) => { running = next },
  }
}

function labels(menu: MenuItemConstructorOptions[]): (string | undefined)[] {
  return menu.map(item => item.type === 'separator' ? 'separator' : item.label)
}

it('shows the application icon with its name as the tooltip and an Open / Logs / Quit menu', () => {
  const f = setup()
  expect(native.createFromPath).toHaveBeenCalledWith('C:/app/resources/tray.ico')
  expect(f.native.image).toEqual({ path: 'C:/app/resources/tray.ico' })
  expect(f.native.setToolTip).toHaveBeenCalledWith('DeepSeek Harness')
  expect(labels(native.menus[0]!)).toEqual([
    'Open DeepSeek Harness', 'separator', 'Open Log Folder', 'separator', 'Quit DeepSeek Harness',
  ])
  expect(f.native.setContextMenu).toHaveBeenCalledWith({ template: native.menus[0] })
})

it('toggles the window on a single click and always restores on a double-click', () => {
  const f = setup()
  f.native.emit('click')
  expect(f.toggle).toHaveBeenCalledOnce()
  expect(f.open).not.toHaveBeenCalled()
  f.native.emit('double-click')
  expect(f.open).toHaveBeenCalledOnce()

  const menu = native.menus[0]!
  ;(menu[0] as { click: () => void }).click()
  ;(menu[2] as { click: () => void }).click()
  ;(menu[4] as { click: () => void }).click()
  expect(f.open).toHaveBeenCalledTimes(2)
  expect(f.openLogs).toHaveBeenCalledOnce()
  expect(f.quit).toHaveBeenCalledOnce()
})

it('falls back to opening when no toggle is supplied', () => {
  const open = vi.fn()
  const tray = new DesktopTray({ iconPath: 'C:/ico', locale: () => resolveDesktopLocale('en'), open,
    openLogs: vi.fn(), quit: vi.fn() })
  native.trays.at(-1)!.emit('click')
  expect(open).toHaveBeenCalledOnce()
  tray.dispose()
})

it('shows the running task count in the tooltip and degrades to the static name when unavailable', () => {
  const f = setup()
  f.setRunning(3)
  f.tray.relabel()
  expect(f.native.setToolTip).toHaveBeenLastCalledWith('DeepSeek Harness — 3 task(s) running')
  f.setLocale('zh')
  f.tray.relabel()
  expect(f.native.setToolTip).toHaveBeenLastCalledWith('DeepSeek Harness — 3 个任务运行中')
  f.setLocale('en')
  f.setRunning(undefined)
  f.tray.relabel()
  expect(f.native.setToolTip).toHaveBeenLastCalledWith('DeepSeek Harness')
})

it('survives a throwing running-task reader', () => {
  const tray = new DesktopTray({
    iconPath: 'C:/ico',
    locale: () => resolveDesktopLocale('en'),
    open: vi.fn(),
    openLogs: vi.fn(),
    runningTasks: () => { throw new Error('host exploded') },
    quit: vi.fn(),
  })
  expect(() => { tray.relabel() }).not.toThrow()
  expect(native.trays.at(-1)!.setToolTip).toHaveBeenCalledWith('DeepSeek Harness')
  tray.dispose()
})

it('relabels the menu in the current locale and ignores relabel after disposal', () => {
  const f = setup()
  f.setLocale('zh')
  f.tray.relabel()
  expect(labels(native.menus[1]!)).toEqual([
    '打开 DeepSeek Harness', 'separator', '打开日志目录', 'separator', '退出 DeepSeek Harness',
  ])
  f.tray.dispose()
  f.tray.dispose()
  expect(f.native.destroy).toHaveBeenCalledOnce()
  f.tray.relabel()
  expect(native.menus).toHaveLength(2)
})
