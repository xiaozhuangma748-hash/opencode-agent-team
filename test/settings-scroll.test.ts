import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const GUI_URL = new URL("../gui/init.ts", import.meta.url)
const ROOT = "ses_root"
const DIR = "/qa/work"

function walk(node: any): any[] {
  if (!node || typeof node !== "object") return []
  const out = [node]
  for (const child of node.children || []) out.push(...walk(child))
  return out
}

function loadSettingsPage(): any {
  const source = readFileSync(GUI_URL, "utf8")
  expect(source.startsWith('import plugin from "@opencode/plugin"\nimport ui from "@opencode/ui"')).toBe(true)
  const stripped = source
    .replace('import plugin from "@opencode/plugin"', "")
    .replace('import ui from "@opencode/ui"', "")
    .replace("export default plugin.defineWindow", "return plugin.defineWindow")
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(stripped)
  const factory = new Function("plugin", "ui", "task", executable)

  const noop = () => {}
  let version = 0
  const signal = {
    Fire() { version += 1 },
    Version() { return version },
  }
  const settingsPages: any[] = []
  const services: Record<string, any> = {
    Sessions: {
      Get: (id: string) => ({ id, directory: DIR, created: 1 }),
      Routed: () => ({ id: ROOT, directory: DIR }),
      List: () => [{ id: ROOT, directory: DIR }],
      Changed: { Connect: noop },
      RoutedChanged: { Connect: noop },
    },
    Server: {
      EncodeUri: (value: string) => encodeURIComponent(value),
      async RequestAsync() {
        return { ok: true, json: { output: { ok: true, settings: {} } } }
      },
      OnEvent: () => ({ Connect: noop }),
    },
    Toast: { Success: noop, Error: noop, Info: noop },
    Layout: { SideWidth: () => 360, TogglePanel: noop, Focus: noop, PanelState: () => "closed" },
    Tabs: { Open: noop },
    Dialog: { Open: noop, Close: noop, IsOpen: () => false },
  }
  const serviceProxy = new Proxy({}, {
    get(_target, name: string) {
      return services[name] || new Proxy({}, { get: () => noop })
    },
  })
  const ctx = {
    GetService: (name: string) => serviceProxy[name as keyof typeof serviceProxy],
    CreateSignal: () => signal,
    AddSlot: () => ({ Withdraw: noop, Refresh: noop }),
    AddPanel: noop,
    AddWindow: noop,
    AddComposerPill: noop,
    AddSettingsPage: (spec: any) => {
      settingsPages.push(spec)
      return { Withdraw: noop, Refresh: noop }
    },
    AddMentionProvider: noop,
    AddCommand: noop,
  }
  const pluginMock = { defineWindow: (setup: (c: any) => void) => ({ setup }) }
  const uiMock = new Proxy({}, {
    get: (_t, name: string) => (first: any, ...rest: any[]) =>
      name === "text" || name === "icon"
        ? { kind: name, text: first, props: rest[0] || {}, children: rest.slice(1).flat() }
        : { kind: name, props: first, children: rest.flat() },
  })
  const taskMock = {
    spawn: (fn: any) => { void Promise.resolve().then(fn).catch(() => {}) },
    wait: () => new Promise(() => {}),
  }
  const half = factory(pluginMock, uiMock, taskMock)
  half.setup(ctx)
  const page = settingsPages.find((item) => item.id === "settings")
  expect(page).toBeTruthy()
  return page
}

describe("设置页滚动由宿主统一负责", () => {
  test("设置页根节点不带 scrollY 与 h full，页头/页签/当前页签内容均保持", () => {
    const page = loadSettingsPage()
    const view = {
      Memo: (_key: string, _version: string, render: () => any) => render(),
      Handler: (fn: any) => fn,
    }
    const tree = page.render(view, { target: "" })
    expect(tree.kind).toBe("col")
    expect(tree.props?.w).toBe("full")
    expect(tree.props?.pad).toBe(16)
    expect(tree.props?.gap).toBe(14)
    expect(tree.props?.scrollY).toBeUndefined()
    expect(tree.props?.h).toBeUndefined()
    expect("scrollY" in tree.props).toBe(false)
    expect("h" in tree.props).toBe(false)

    const nodes = walk(tree)
    expect(nodes.filter((node) => node.props?.scrollY === true)).toHaveLength(0)
    const texts = nodes.filter((node) => node.kind === "text").map((node) => String(node.text ?? ""))
    expect(texts).toContain("智能体团队")
    const tabs = nodes
      .filter((node) => node.kind === "button" && String(node.props?.key || "").startsWith("settings-tab:"))
      .map((node) => String(node.props?.text || ""))
    expect(tabs).toEqual(["通用", "角色模型", "侧栏"])
    expect(nodes.some((node) => node.kind === "settingsList" && node.props?.title === "默认配置")).toBe(true)
    expect(texts.some((text) => text.includes("以下为新建团队的默认值"))).toBe(true)
  })
})
