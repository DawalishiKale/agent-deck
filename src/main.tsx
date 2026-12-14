import { render } from '@opentui/solid'
import { statSync } from 'node:fs'
import { App } from './app.tsx'
import { Catalog, expand, projectRows } from './history'
import { harnesses } from './rpc'
import { restoreLast, restoreRestart, saveLast, type Workspace } from './restart'
import { Session } from './session'
import { ensure, manageService, RemoteSession } from './service-client'
import pkg from '../package.json'

const base = process.env.AGENT_DECK_CWD || process.cwd()
delete process.env.AGENT_DECK_CWD
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  console.log(`agent-deck v${pkg.version}`)
  process.exit(0)
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Agent Deck v${pkg.version} · deck [--standalone] [-c] [codex|agy|opencode] [directory]
  deck            自动连接或启动当前用户的 Deck 后台服务
  deck service status|start|stop|restart  查看、启动、停止或重启服务
  -v, --version   显示版本号
  --standalone    独立运行，关闭终端会结束本地任务
  -c, --continue  恢复上次退出的标签、项目、文字和图片草稿
  deck agy -c [目录]  继续该项目最近的 AGY 会话，也可指定 codex 或 opencode
  Ctrl+X D、/detach 或 Ctrl+Q  退出前端，任务继续；deck -c 重连
  /          实时匹配命令，↑↓ 选择、Tab 补全、Esc 收起
  Ctrl+V     粘贴图片或文本           /image 路径  添加本地图片
  Ctrl+X I   放大预览，Esc 返回；空输入时 Backspace 移除最后一张图片
  /harness   新建或选择 Harness       /session  查找当前 Harness 的主会话
  /project   按项目浏览或打开目录     /tabs     切换标签页
  /usage     账户剩余额度和重置时间，Enter 刷新；Codex 和 AGY 也可用 /quota
  /credits   查看 AGY 剩余 G1 积分
  /clear     当前标签开始空白会话，保留历史；/new 新建标签，/reopen 恢复
  AGY、Codex：/resume 选择历史，/think on|off 显示或隐藏思考，/effort high 设置强度
  /model [名称]  /mode [模式]  /skills  /context  /compact  /exit
  会话或项目列表：Shift+Tab 筛选 Harness；会话列表：Tab 切换项目范围
  项目列表：Ctrl+D 隐藏或恢复项目；Tab 查看全部目录（含隐藏和失效目录）
  项目列表：Ctrl+N 添加或创建目录，Delete 从 Deck 移除，Tab 后 Delete 恢复
  会话列表：Ctrl+N 在选定范围新建，Delete 确认删除原生会话
  /new-project [路径]  /remove-project  /delete-session
  /session [codex|agy|opencode|all] [关键词]   跨项目搜索
  Ctrl+P     全部命令                 Alt+J/K   下一个 / 上一个标签页
  F1         搜索快捷键               Ctrl+X P  后端命令与扩展
  Ctrl+X L   切换会话                 Ctrl+X M  切换模型
  Ctrl+X H   切换 Harness             Ctrl+X A  选择 Agent 或模式
  Ctrl+X F   查找会话内容             Ctrl+X G  会话时间线
  查找：Tab 提问/全文，Enter 定位，Alt+← 返回，Ctrl+E 复用，Ctrl+U 原地回退
  空输入双 Esc 或 /undo、/rewind [关键词]：撤回所选提问及后续对话，保留文件
  OpenCode 重新发送前可 /redo；Codex 和 AGY 不可重做。AGY 通过 tmux 调用原生回退
  Ctrl+R 在查找中为 OpenCode、Codex 分支或重写，在 AGY 中原地回退
  Shift+Tab  切换 Agent 或模式        Ctrl+T    切换思考强度
  Ctrl+N     新会话                   Ctrl+W    关闭标签页
  Ctrl+X R   恢复已关闭的标签页       Ctrl+Shift+T  Kitty 在当前项目新开终端标签
  /restart   重启 Deck，恢复已打开的标签页、会话和草稿
  Ctrl+Q     退出                     Esc       返回或停止生成
Deck 默认以当前用户完整权限运行，自动同意后端的普通工具权限请求。`)
  process.exit(0)
}
function fail(error: Error): never { console.error(error.message); process.exit(1) }
async function main() {
  if (args[0] === 'service') {
    if (args[1] === 'serve') {
      const { startServiceHost } = await import('./service-host')
      startServiceHost()
      return
    }
    await manageService(args[1] ?? 'status').catch(fail)
    process.exit(0)
  }
  const flag = (key: string) => args.includes(key) && !!args.splice(args.indexOf(key), 1)
  const standalone = flag('--standalone'), live = flag('--live')
  const resume = args.includes('-c') || args.includes('--continue')
  if (resume) args.splice(args.findIndex(a => a === '-c' || a === '--continue'), 1)
  const harness = harnesses.find(h => h === args[0])
  if (harness) args.shift()
  const cwd = expand(base, args[0] ?? '.')
  if (args.length > 1 || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    console.error('请指定有效项目目录。用法：deck [--standalone] [-c] [codex|agy|opencode] [directory]')
    process.exit(1)
  }
  const key = process.env.AGENT_DECK_RESTART
  delete process.env.AGENT_DECK_RESTART
  const service = standalone ? undefined : await ensure().catch(fail)
  async function continuedWorkspace() {
    if (!harness && !args.length) {
      const saved = await restoreLast()
      if (saved || !resume) return saved
    }
    const source = harness ?? 'opencode'
    const catalog = new Catalog(source, () => {}, service)
    try {
      await catalog.refresh(cwd)
      if (catalog.error) throw Error(catalog.error)
      const entry = projectRows(catalog.entries, '', cwd)[0]
      if (!entry) throw Error(`${cwd} 暂无可继续的 ${source} 会话。用 deck 新建会话。`)
      const tab = new Session(source, cwd, entry)
      const client = catalog.take(cwd)
      if (client) tab.acquire = () => client
      return { tabs: [tab], active: 0, sidebar: true }
    } finally { catalog.close() }
  }
  const workspace: Workspace | undefined = key ? await restoreRestart(key).catch(fail)
    : resume || (live && !harness && !args.length) ? await continuedWorkspace().catch(fail) : undefined
  if (workspace && service) {
    workspace.tabs = workspace.tabs.map(saved => {
      const tab = new RemoteSession(service, saved.harness, saved.cwd)
      Object.assign(tab.state, saved.state)
      if (saved.serviceKey) { tab.serviceKey = saved.serviceKey; tab.restored = true }
      return tab
    })
  }
  await render(() => <App cwd={cwd} harness={harness ?? 'opencode'} workspace={workspace} service={service} onExit={saveLast} />, {
    useMouse: true, exitOnCtrlC: false, consoleMode: 'disabled', targetFps: 60,
  })
}

await main()
