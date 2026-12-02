# 聊天框截图 / Screenshot to composer

在聊天输入框的发送键旁边加一个截图键。点一下，Harness 窗口先最小化，屏幕上出现选区层：拖出一个矩形，松手后这块画面就直接变成聊天框里的图片附件，等你发送。按 `Esc` 或点右键取消。

A camera control beside the composer's send area. It minimizes the window, shows a full-screen region picker over the frozen desktop, and drops the crop into the chat box as an image attachment.

![发送键旁的相机按钮与选区界面](docs/preview.png)

## 安装 / Install

只支持 **Windows**：需要 Harness 桌面版，或 Windows 上跑着的 `dsh web`。

**中文**

- **本地目录**：插件页 → 添加插件 → 选中本仓库目录。
- **从 GitHub**：安装目标填
  `git+https://github.com/FinX141/dsh-screenshot-capture.git`

装好后在 **插件** 页面确认 `screenshot-capture` 这一行是启用状态，然后新开一个会话，发送键旁边就会出现相机按钮。

**English**

Windows only — Harness Desktop, or `dsh web` running on Windows.

- **Local directory**: Plugins → Add plugin → select this repository folder.
- **From GitHub**: install target
  `git+https://github.com/FinX141/dsh-screenshot-capture.git`

Confirm the `screenshot-capture` row is enabled on the Plugins page, then start a new session: the camera button appears next to the send control.

## 行为

- **最小化**：点击后先最小化 Harness 窗口，截图里不会出现自己；选区结束（或取消）后窗口自动还原，最大化状态保持不变。
- **矩形选区**：拖拽时显示尺寸；`Esc` 或右键取消，120 秒无操作也会自动取消。顶部提示跟随界面语言（中文 / English）。
- **直接变附件**：截图不写任何图片文件——没有截图文件夹、没有临时 PNG。画面只在本机内存里裁剪并编码成 PNG，再经由输入框自带的粘贴入口变成待发送的图片附件。
- **失败提示**：截图失败或输入框此刻不接受附件时，界面底部会给出提示。

## 关于"不存本地"

插件自身不落盘。但截图一旦作为附件进入对话，就会像手动粘贴的图片一样被 Harness 的会话附件存储接管（发送后随会话历史保存）。这是"变成聊天附件"的必然结果，不是另存的截图文件。如果连附件存储也不想留，请不要发送，或从草稿里移除这张图。

## 平台与限制

- 仅 Windows。需要 `pwsh`（PowerShell 7）或系统中自带的 Windows PowerShell。
- 需要桌面应用窗口标题以 `DeepSeek Harness` 结尾才能自动最小化；在浏览器里打开 Web 界面时无法最小化浏览器，截图会包含当前窗口。
- 截图只经由本机回环地址的鉴权接口传递，不上传任何外部服务。
- 关闭插件后按钮消失，已插入草稿的图片不受影响。

## 实现

- `capture.ps1`：PowerShell + WinForms 实现。设置 per-monitor DPI 感知，抓取整屏到内存位图，显示冻结桌面的选区层，按物理像素裁剪并编码 PNG，全程不写文件；另有 `-RestoreOnly` 兜底模式，在截图进程被强杀后把窗口还原。
- `index.js`：在 `/api/screenshot-capture/region` 注册鉴权路由，串行地启动上面的助手进程并把 PNG 字节作为响应体返回。
- `client.js`：在 `conversation.input.right` 注册截图按钮，把响应包成 `File` 后交给输入框的粘贴入口。

## 卸载

在 **插件** 页面关闭或移除本插件即可；包目录删除后不影响历史会话里的图片。
